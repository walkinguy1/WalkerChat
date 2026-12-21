import 'fake-indexeddb/auto';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  GroupSessionManager,
  InvalidDistribution,
  MissingSenderKey,
  senderKeyScope,
  decodeDistribution,
  encodeDistribution,
} from '../groups';
import { DecryptionFailure, SessionManager, bootstrapIdentity } from '../session';
import { acceptDistribution, buildDistribution, createSenderKey } from '../senderKey';
import { toBase64, utf8 } from '../primitives';
import { CryptoStore } from '../store';
import { Directory } from './directory';
import { installWebLocks } from './webLocks';

const TEST_ITERATIONS = 100;
const GROUP = 'group-1';
/** The original, pre-epoch format. Most tests do not care about membership changes. */
const EPOCH = 0;

installWebLocks();

let counter = 0;

/** A group member: pairwise sessions plus a group manager. */
class Member {
  store!: CryptoStore;
  sessions!: SessionManager;
  groups!: GroupSessionManager;
  deviceRowId = '';

  readonly userId: string;

  private constructor(userId: string) {
    this.userId = userId;
  }

  static async create(userId: string, directory: Directory, label = 'primary'): Promise<Member> {
    const member = new Member(userId);
    counter += 1;

    member.store = await CryptoStore.unlock('password ' + userId + label, {
      databaseName: `groups-test-${userId}-${label}-${counter}`,
      iterations: TEST_ITERATIONS,
    });

    const bootstrap = await bootstrapIdentity(member.store);
    member.deviceRowId = directory.publish(userId, bootstrap.publish!);

    member.sessions = new SessionManager({
      store: member.store,
      identity: bootstrap.identity,
      fetchBundle: (peerUserId) => directory.claim(peerUserId),
    });
    member.groups = new GroupSessionManager({
      store: member.store,
      sessions: member.sessions,
      selfId: userId,
    });

    return member;
  }

  /** Accept a distribution that arrived over the pairwise session. */
  async receiveDistribution(
    from: { userId: string; deviceRowId: string },
    ciphertext: string,
    members: readonly string[] = ['alice', 'bob', 'carol'],
    epoch: number = EPOCH,
  ): Promise<void> {
    const plaintext = await this.sessions.decrypt(from, ciphertext);
    const distribution = decodeDistribution(plaintext);
    if (!distribution) {
      throw new Error('Expected a sender key distribution');
    }
    await this.groups.acceptDistribution(distribution, {
      groupId: GROUP,
      epoch,
      authenticatedSenderId: from.userId,
      memberIds: members,
    });
  }

  close(): void {
    this.store.close();
  }
}

let directory: Directory;

beforeEach(() => {
  directory = new Directory();
});

/** Send a group message and deliver every distribution it produced. */
const broadcast = async (
  sender: Member,
  members: Member[],
  text: string,
): Promise<string> => {
  const memberIds = [...new Set(members.map((member) => member.userId))];
  const { message, distributions } = await sender.groups.encrypt(GROUP, EPOCH, memberIds, text);

  // Distributions are addressed to devices, so each installation of a member gets its
  // own copy over its own pairwise session.
  for (const distribution of distributions) {
    const recipient = members.find(
      (member) => member.deviceRowId === distribution.deviceRowId,
    );
    await recipient?.receiveDistribution(
      { userId: sender.userId, deviceRowId: sender.deviceRowId },
      distribution.ciphertext,
    );
  }

  return message;
};

describe('distribution encoding', () => {
  it('round-trips', () => {
    const state = createSenderKey(GROUP, 'alice');
    const distribution = buildDistribution(state);
    const decoded = decodeDistribution(encodeDistribution(distribution));

    expect(decoded).toEqual(distribution);
  });

  it('returns null for an ordinary message', () => {
    expect(decodeDistribution('just a normal message')).toBeNull();
    expect(decodeDistribution('{"_wc":1,"caption":"hi"}')).toBeNull();
    expect(decodeDistribution('{ not json')).toBeNull();
  });
});

describe('group messaging end to end', () => {
  it('delivers one ciphertext to every member', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const carol = await Member.create('carol', directory);
    const members = [alice, bob, carol];

    const message = await broadcast(alice, members, 'hello everyone');

    expect(await bob.groups.decrypt(GROUP, EPOCH, 'alice', message)).toBe('hello everyone');
    expect(await carol.groups.decrypt(GROUP, EPOCH, 'alice', message)).toBe('hello everyone');

    members.forEach((member) => member.close());
  });

  it('lets every member send', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const members = [alice, bob];

    const fromAlice = await broadcast(alice, members, 'from alice');
    expect(await bob.groups.decrypt(GROUP, EPOCH, 'alice', fromAlice)).toBe('from alice');

    const fromBob = await broadcast(bob, members, 'from bob');
    expect(await alice.groups.decrypt(GROUP, EPOCH, 'bob', fromBob)).toBe('from bob');

    members.forEach((member) => member.close());
  });

  it('distributes the sender key only once', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const members = [alice, bob];

    const first = await alice.groups.encrypt(GROUP, EPOCH, ['alice', 'bob'], 'one');
    expect(first.distributions).toHaveLength(1);

    // The chain already exists, so later sends carry no distribution.
    const second = await alice.groups.encrypt(GROUP, EPOCH, ['alice', 'bob'], 'two');
    expect(second.distributions).toHaveLength(0);

    members.forEach((member) => member.close());
  });

  it('carries a long conversation', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const members = [alice, bob];

    let message = await broadcast(alice, members, 'first');
    expect(await bob.groups.decrypt(GROUP, EPOCH, 'alice', message)).toBe('first');

    for (let index = 0; index < 20; index += 1) {
      message = await broadcast(alice, members, 'message ' + index);
      expect(await bob.groups.decrypt(GROUP, EPOCH, 'alice', message)).toBe('message ' + index);
    }

    members.forEach((member) => member.close());
  });

  it('survives a reload, because chains are persisted', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const members = [alice, bob];

    const message = await broadcast(alice, members, 'before reload');
    expect(await bob.groups.decrypt(GROUP, EPOCH, 'alice', message)).toBe('before reload');

    // Rebuild Bob's manager against the same vault, as a page reload would.
    const revived = new GroupSessionManager({
      store: bob.store,
      sessions: bob.sessions,
      selfId: 'bob',
    });
    const next = await broadcast(alice, members, 'after reload');
    expect(await revived.decrypt(GROUP, EPOCH, 'alice', next)).toBe('after reload');

    members.forEach((member) => member.close());
  });

  it('fails cleanly for a member whose sender key we never received', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    const { message } = await alice.groups.encrypt(GROUP, EPOCH, ['alice', 'bob'], 'undelivered key');

    // Bob never got the distribution, so this must fail rather than render anything.
    await expect(bob.groups.decrypt(GROUP, EPOCH, 'alice', message)).rejects.toThrow(DecryptionFailure);

    alice.close();
    bob.close();
  });

  it('rejects a tampered group message', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const members = [alice, bob];

    const message = await broadcast(alice, members, 'authentic');
    const bytes = Uint8Array.from(atob(message), (char) => char.charCodeAt(0));
    bytes[8] ^= 0xff;
    const tampered = btoa(String.fromCharCode(...bytes));

    await expect(bob.groups.decrypt(GROUP, EPOCH, 'alice', tampered)).rejects.toThrow(DecryptionFailure);

    members.forEach((member) => member.close());
  });

  it('rejects a message replayed into another group', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const members = [alice, bob];

    const message = await broadcast(alice, members, 'for group one');
    await expect(bob.groups.decrypt('group-2', EPOCH, 'alice', message)).rejects.toThrow();

    members.forEach((member) => member.close());
  });
});

describe('membership epochs', () => {
  type Roster = readonly string[];

  /** Start `sender`'s chain for `epoch` and deliver it to `recipients`, as the app does. */
  const startEpoch = async (
    sender: Member,
    epoch: number,
    roster: Roster,
    recipients: Member[],
  ): Promise<void> => {
    const distributions = await sender.groups.startEpoch(GROUP, epoch, [...roster]);
    for (const distribution of distributions) {
      const recipient = recipients.find((member) => member.deviceRowId === distribution.deviceRowId);
      await recipient?.receiveDistribution(
        { userId: sender.userId, deviceRowId: sender.deviceRowId },
        distribution.ciphertext,
        roster,
        epoch,
      );
    }
  };

  const send = async (sender: Member, epoch: number, roster: Roster, text: string) =>
    (await sender.groups.encrypt(GROUP, epoch, [...roster], text)).message;

  it('keeps epoch 0 in the original format, so existing groups still decrypt', () => {
    expect(senderKeyScope(GROUP, 0)).toBe(GROUP);
    expect(senderKeyScope(GROUP, 3)).toBe(`${GROUP}@3`);
  });

  it.each([-1, 1.5, Number.NaN])('refuses the invalid epoch %s', (bad) => {
    expect(() => senderKeyScope(GROUP, bad)).toThrow(RangeError);
  });

  it('cannot read a later epoch with the earlier epoch key it already holds', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const carol = await Member.create('carol', directory);

    const before = await broadcast(alice, [alice, bob, carol], 'while carol was here');
    expect(await carol.groups.decrypt(GROUP, 0, 'alice', before)).toBe('while carol was here');

    // Carol is removed. Her store stays open: she keeps everything she was ever given.
    await startEpoch(alice, 1, ['alice', 'bob'], [bob]);
    const after = await send(alice, 1, ['alice', 'bob'], 'after carol left');

    expect(await bob.groups.decrypt(GROUP, 1, 'alice', after)).toBe('after carol left');
    // She has no epoch-1 chain, and says so rather than guessing...
    await expect(carol.groups.decrypt(GROUP, 1, 'alice', after)).rejects.toThrow(MissingSenderKey);
    // ...and her epoch-0 chain cannot be coaxed into reading it either: the epoch is part of
    // the authenticated data and the chains are unrelated.
    await expect(carol.groups.decrypt(GROUP, 0, 'alice', after)).rejects.toThrow(
      DecryptionFailure,
    );

    [alice, bob, carol].forEach((member) => member.close());
  });

  it('does not derive the new chain from anything the old one held', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    await startEpoch(alice, 0, ['alice', 'bob'], [bob]);
    const before = await alice.store.loadSenderKey(senderKeyScope(GROUP, 0), 'alice');
    await startEpoch(alice, 1, ['alice', 'bob'], [bob]);
    const after = await alice.store.loadSenderKey(senderKeyScope(GROUP, 1), 'alice');

    expect(after).not.toBeNull();
    expect(Array.from(after!.chainKey)).not.toEqual(Array.from(before!.chainKey));
    expect(Array.from(after!.signingPublicKey)).not.toEqual(
      Array.from(before!.signingPublicKey),
    );

    alice.close();
    bob.close();
  });

  it('refuses to relabel a message as belonging to a different epoch', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    await startEpoch(alice, 0, ['alice', 'bob'], [bob]);
    await startEpoch(alice, 1, ['alice', 'bob'], [bob]);
    const message = await send(alice, 1, ['alice', 'bob'], 'epoch one');

    await expect(bob.groups.decrypt(GROUP, 0, 'alice', message)).rejects.toThrow(
      DecryptionFailure,
    );
    expect(await bob.groups.decrypt(GROUP, 1, 'alice', message)).toBe('epoch one');

    alice.close();
    bob.close();
  });

  it('still reads a late message from the previous epoch', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    await startEpoch(alice, 0, ['alice', 'bob'], [bob]);
    const late = await send(alice, 0, ['alice', 'bob'], 'sent just before the change');
    await startEpoch(alice, 1, ['alice', 'bob'], [bob]);

    expect(await bob.groups.decrypt(GROUP, 0, 'alice', late)).toBe('sent just before the change');

    alice.close();
    bob.close();
  });

  it('reports a missing key, rather than a failure, for a member who missed the distribution', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    // Bob is offline: Alice's epoch-1 chain is created but he never receives it.
    await alice.groups.startEpoch(GROUP, 1, ['alice', 'bob']);
    const message = await send(alice, 1, ['alice', 'bob'], 'did you get this');

    const failure = await bob.groups.decrypt(GROUP, 1, 'alice', message).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MissingSenderKey);
    expect(failure).toMatchObject({ groupId: GROUP, senderId: 'alice', epoch: 1 });

    alice.close();
    bob.close();
  });

  it('reads the message once the missed distribution arrives late', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    const distributions = await alice.groups.startEpoch(GROUP, 1, ['alice', 'bob']);
    const message = await send(alice, 1, ['alice', 'bob'], 'better late than never');
    await expect(bob.groups.decrypt(GROUP, 1, 'alice', message)).rejects.toThrow(MissingSenderKey);

    await bob.receiveDistribution(
      { userId: 'alice', deviceRowId: alice.deviceRowId },
      distributions[0].ciphertext,
      ['alice', 'bob'],
      1,
    );

    // The distribution carries the chain as it was when it was made, and the message is
    // iteration 0, so the late distribution is enough.
    expect(await bob.groups.decrypt(GROUP, 1, 'alice', message)).toBe('better late than never');

    alice.close();
    bob.close();
  });

  it('is idempotent: starting an epoch twice distributes once', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    const first = await alice.groups.startEpoch(GROUP, 1, ['alice', 'bob']);
    const second = await alice.groups.startEpoch(GROUP, 1, ['alice', 'bob']);

    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual([]);

    alice.close();
    bob.close();
  });

  it('refuses a distribution made for a different epoch than the relay event named', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    const distributions = await alice.groups.startEpoch(GROUP, 1, ['alice', 'bob']);

    await expect(
      bob.receiveDistribution(
        { userId: 'alice', deviceRowId: alice.deviceRowId },
        distributions[0].ciphertext,
        ['alice', 'bob'],
        2,
      ),
    ).rejects.toThrow(InvalidDistribution);

    alice.close();
    bob.close();
  });

  it('ignores a repeated distribution instead of winding the chain backwards', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const roster = ['alice', 'bob'];
    const from = { userId: 'alice', deviceRowId: alice.deviceRowId };
    const scope = senderKeyScope(GROUP, 1);

    const [initial] = await alice.groups.startEpoch(GROUP, 1, roster);
    await bob.receiveDistribution(from, initial.ciphertext, roster, 1);
    const snapshot = buildDistribution((await alice.store.loadSenderKey(scope, 'alice'))!);

    const first = await send(alice, 1, roster, 'one');
    expect(await bob.groups.decrypt(GROUP, 1, 'alice', first)).toBe('one');

    // The same chain, delivered again from an earlier point (a retry or a resync). It is a
    // fresh pairwise message, so the pairwise layer accepts it; the chain check must not.
    const replayed = await alice.sessions.encryptForUser('bob', encodeDistribution(snapshot));
    await bob.receiveDistribution(from, Object.values(replayed)[0], roster, 1);

    // Had Bob been wound back to iteration 0, he could read message one a second time.
    await expect(bob.groups.decrypt(GROUP, 1, 'alice', first)).rejects.toThrow(DecryptionFailure);
    const second = await send(alice, 1, roster, 'two');
    expect(await bob.groups.decrypt(GROUP, 1, 'alice', second)).toBe('two');

    alice.close();
    bob.close();
  });

  it('re-sends our chain to one member at its current position', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const carol = await Member.create('carol', directory);
    const roster = ['alice', 'bob', 'carol'];
    const from = { userId: 'alice', deviceRowId: alice.deviceRowId };

    await alice.groups.startEpoch(GROUP, 1, roster); // Bob and Carol both miss it.
    const early = await send(alice, 1, roster, 'sent before bob asked');

    const answer = await alice.groups.distributeTo(GROUP, 1, 'bob');
    expect(answer.map((entry) => entry.userId)).toEqual(['bob']);
    await bob.receiveDistribution(from, answer[0].ciphertext, roster, 1);

    // From here on Bob can read; what came before his resync is not recoverable.
    const next = await send(alice, 1, roster, 'sent after the resync');
    expect(await bob.groups.decrypt(GROUP, 1, 'alice', next)).toBe('sent after the resync');
    await expect(bob.groups.decrypt(GROUP, 1, 'alice', early)).rejects.toThrow(DecryptionFailure);
    // Carol was not asked for and received nothing.
    await expect(carol.groups.decrypt(GROUP, 1, 'alice', next)).rejects.toThrow(MissingSenderKey);

    [alice, bob, carol].forEach((member) => member.close());
  });

  it('has nothing to re-send before it has a chain of its own for that epoch', async () => {
    const alice = await Member.create('alice', directory);

    expect(await alice.groups.distributeTo(GROUP, 1, 'bob')).toEqual([]);

    alice.close();
  });

  it('never re-distributes a chain it was merely given', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const carol = await Member.create('carol', directory);
    const roster = ['alice', 'bob', 'carol'];

    const [toBob] = await alice.groups.startEpoch(GROUP, 1, roster);
    await bob.receiveDistribution(
      { userId: 'alice', deviceRowId: alice.deviceRowId },
      toBob.ciphertext,
      roster,
      1,
    );

    // Bob holds Alice's chain but not as its owner, so he cannot pass it on as his own.
    expect(await bob.groups.distributeTo(GROUP, 1, 'carol')).toEqual([]);
    // And nobody is asked to send their key to themselves.
    expect(await alice.groups.distributeTo(GROUP, 1, 'alice')).toEqual([]);

    [alice, bob, carol].forEach((member) => member.close());
  });

  it('refuses to re-send a receive-only chain even if one is stored under our own id', async () => {
    const alice = await Member.create('alice', directory); // so there is a device to send to
    const bob = await Member.create('bob', directory);
    const scope = senderKeyScope(GROUP, 1);

    // A chain with no signing private key is one we were *given*. If one ever sat under our
    // own id, handing it on would let us vouch for a key we do not own.
    await bob.store.saveSenderKey(
      acceptDistribution(buildDistribution(createSenderKey(scope, 'bob'))),
    );

    expect(await bob.groups.distributeTo(GROUP, 1, 'alice')).toEqual([]);

    alice.close();
    bob.close();
  });

  it('forgets every epoch of a group', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const roster = ['alice', 'bob'];

    await startEpoch(alice, 0, roster, [bob]);
    await startEpoch(alice, 1, roster, [bob]);
    const old = await send(alice, 0, roster, 'old');
    const current = await send(alice, 1, roster, 'current');
    expect(await bob.groups.decrypt(GROUP, 0, 'alice', old)).toBe('old');
    expect(await bob.groups.decrypt(GROUP, 1, 'alice', current)).toBe('current');

    await bob.groups.forget(GROUP);

    const next0 = await send(alice, 0, roster, 'next old');
    const next1 = await send(alice, 1, roster, 'next current');
    await expect(bob.groups.decrypt(GROUP, 0, 'alice', next0)).rejects.toThrow(MissingSenderKey);
    await expect(bob.groups.decrypt(GROUP, 1, 'alice', next1)).rejects.toThrow(MissingSenderKey);

    alice.close();
    bob.close();
  });
});

describe('groups across multiple devices', () => {
  it('distributes a sender key to every device of every member', async () => {
    const alice = await Member.create('alice', directory);
    const bobLaptop = await Member.create('bob', directory, 'laptop');
    const bobPhone = await Member.create('bob', directory, 'phone');
    const members = [alice, bobLaptop, bobPhone];

    const message = await broadcast(alice, members, 'reaches both of bob devices');

    // One group ciphertext, but the *key* to read it had to reach each device
    // separately over its own pairwise session.
    expect(await bobLaptop.groups.decrypt(GROUP, EPOCH, 'alice', message)).toBe(
      'reaches both of bob devices',
    );
    expect(await bobPhone.groups.decrypt(GROUP, EPOCH, 'alice', message)).toBe(
      'reaches both of bob devices',
    );

    members.forEach((member) => member.close());
  });

  it('produces one distribution per device, not per member', async () => {
    const alice = await Member.create('alice', directory);
    await Member.create('bob', directory, 'laptop');
    await Member.create('bob', directory, 'phone');

    const { distributions } = await alice.groups.encrypt(GROUP, EPOCH, ['alice', 'bob'], 'hello');
    expect(distributions).toHaveLength(2);

    alice.close();
  });
});

describe('distribution decoding is strict', () => {
  const valid = () => {
    const state = createSenderKey(GROUP, 'alice');
    return JSON.parse(encodeDistribution(buildDistribution(state))) as Record<string, unknown>;
  };

  it.each([
    ['a negative iteration', { iteration: -1 }],
    ['a fractional iteration', { iteration: 1.5 }],
    ['an iteration past uint32', { iteration: 2 ** 32 }],
    ['a string iteration', { iteration: '3' }],
    ['a short chain key', { chainKey: toBase64(new Uint8Array(16)) }],
    ['a short signing key', { signingPublicKey: toBase64(new Uint8Array(31)) }],
    ['a non-string owner', { senderId: 7 }],
  ])('returns null for %s', (_label, override) => {
    expect(decodeDistribution(JSON.stringify({ ...valid(), ...override }))).toBeNull();
  });

  it('still accepts the largest legal iteration', () => {
    const decoded = decodeDistribution(JSON.stringify({ ...valid(), iteration: 2 ** 32 - 1 }));
    expect(decoded?.iteration).toBe(2 ** 32 - 1);
  });
});

describe('a distribution is bound to the authenticated sender', () => {
  it('rejects a member who claims to be someone else', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);
    const mallory = await Member.create('carol', directory);

    // Mallory builds a chain under her own signing key, but labels it as Alice's, then
    // sends it to Bob over her *own* genuine pairwise session.
    const forged = createSenderKey(GROUP, 'alice');
    const envelopes = await mallory.sessions.encryptForUser('bob', encodeDistribution(buildDistribution(forged)));
    const [ciphertext] = Object.values(envelopes);

    await expect(
      bob.receiveDistribution(
        { userId: 'carol', deviceRowId: mallory.deviceRowId },
        ciphertext,
      ),
    ).rejects.toThrow(InvalidDistribution);

    // Nothing was installed, so Bob holds no chain for "alice" at all.
    await expect(bob.groups.decrypt(GROUP, EPOCH, 'alice', toBase64(utf8('forged')))).rejects.toThrow(
      DecryptionFailure,
    );

    [alice, bob, mallory].forEach((member) => member.close());
  });

  it('rejects a distribution addressed to a different group', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    const other = createSenderKey('some-other-group', 'alice');
    const envelopes = await alice.sessions.encryptForUser('bob', encodeDistribution(buildDistribution(other)));
    const [ciphertext] = Object.values(envelopes);

    await expect(
      bob.receiveDistribution({ userId: 'alice', deviceRowId: alice.deviceRowId }, ciphertext),
    ).rejects.toThrow(InvalidDistribution);

    alice.close();
    bob.close();
  });

  it('rejects a distribution from someone who is not a member', async () => {
    const alice = await Member.create('alice', directory);
    const bob = await Member.create('bob', directory);

    const { distributions } = await alice.groups.encrypt(GROUP, EPOCH, ['alice', 'bob'], 'hi');

    await expect(
      bob.receiveDistribution(
        { userId: 'alice', deviceRowId: alice.deviceRowId },
        distributions[0].ciphertext,
        ['bob', 'carol'], // Alice has been removed from this roster.
      ),
    ).rejects.toThrow(InvalidDistribution);

    alice.close();
    bob.close();
  });
});
