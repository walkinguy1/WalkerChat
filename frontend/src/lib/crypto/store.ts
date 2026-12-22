/**
 * Encrypted persistence for identity keys, prekeys and ratchet sessions.
 *
 * Two things this fixes about the implementation it replaces:
 *
 *  1. Private keys no longer sit in `localStorage` as extractable PKCS#8. Everything
 *     sensitive is sealed under a key derived from the local vault passphrase, so a stolen
 *     database file is not a stolen identity.
 *  2. Ratchet state survives a reload. The old session cache was an in-memory `Map`,
 *     which meant every refresh silently reset the session.
 *
 * Ratchet state is sealed too, not just the identity key: it holds the root key and
 * chain keys, which are exactly as sensitive as the identity key for reading the
 * current conversation.
 *
 * A note on IndexedDB: a transaction commits as soon as the microtask queue drains
 * without new requests, so awaiting a WebCrypto promise inside one closes it. Every
 * method here does its crypto *before* opening a transaction, and treats the
 * transaction as a short synchronous burst.
 */
import {
  IV_LEN,
  constantTimeEqual,
  fromBase64,
  randomBytes,
  toBase64,
  utf8,
  wipe,
} from './primitives';
import { aeadOpen, aeadSeal } from './primitives';
import type { RatchetState } from './doubleRatchet';
import type { SenderKeyState } from './senderKey';
import type { IdentityKeyPair, OneTimePreKey, SignedPreKey } from './x3dh';

const DB_NAME = 'walkerchat-crypto';
const DB_VERSION = 4;

const STORE_META = 'meta';
const STORE_IDENTITY = 'identity';
const STORE_SIGNED_PREKEYS = 'signedPreKeys';
const STORE_ONE_TIME_PREKEYS = 'oneTimePreKeys';
const STORE_SESSIONS = 'sessions';
const STORE_PEERS = 'peers';
const STORE_OUTGOING = 'outgoing';
const STORE_SENDER_KEYS = 'senderKeys';

const ALL_STORES = [
  STORE_META,
  STORE_IDENTITY,
  STORE_SIGNED_PREKEYS,
  STORE_ONE_TIME_PREKEYS,
  STORE_SESSIONS,
  STORE_PEERS,
  STORE_OUTGOING,
  STORE_SENDER_KEYS,
];

/**
 * OWASP's current floor for PBKDF2-SHA256. Overridable only so tests do not pay it on
 * every case; production callers should leave it alone.
 */
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const VAULT_PASSPHRASE_MIN_LENGTH = 16;

const KDF_VERSION = 1;
const VAULT_VERSION = 2;
const RECORD_VERSION = 1;
const LEGACY_VERIFIER_PLAINTEXT = utf8('walkerchat-vault-v1');
const VERIFIER_PLAINTEXT = utf8('walkerchat-vault-v2');
const MAX_PBKDF2_ITERATIONS = 10_000_000;

type SealedBlob = { iv: Uint8Array; ciphertext: Uint8Array };

type VaultRecord = {
  id: 'vault';
  salt: Uint8Array;
  iterations: number;
  verifier: SealedBlob;
  vaultVersion?: number;
  kdfVersion?: number;
  recordVersion?: number;
};

type VaultOwnerRecord = { id: 'owner'; accountId: string };
type MigrationRecord = {
  id: 'namespace-migration';
  version: 1;
  accountId: string;
  sourceDatabaseName: string;
};

export const accountVaultDatabaseName = (accountId: string): string =>
  `walkerchat-vault-v2-${encodeURIComponent(accountId)}`;

export const legacyVaultDatabaseName = (username: string | null | undefined, accountId: string): string =>
  `walkerchat-crypto-${username || accountId}`;

// --- IndexedDB promise glue ------------------------------------------------

const request = <T>(source: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    source.onsuccess = () => resolve(source.result);
    source.onerror = () => reject(source.error);
  });

const transactionDone = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });

const readAllStores = async (db: IDBDatabase): Promise<Map<string, unknown[]>> => {
  const tx = db.transaction(ALL_STORES, 'readonly');
  const done = transactionDone(tx);
  const records = await Promise.all(
    ALL_STORES.map(async (name) => [name, await request(tx.objectStore(name).getAll())] as const),
  );
  await done;
  return new Map(records);
};

const isDatabaseEmpty = async (db: IDBDatabase): Promise<boolean> => {
  const records = await readAllStores(db);
  return [...records.values()].every((storeRecords) => storeRecords.length === 0);
};

export const openDatabase = (name: string = DB_NAME): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open(name, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_IDENTITY)) {
        db.createObjectStore(STORE_IDENTITY, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SIGNED_PREKEYS)) {
        db.createObjectStore(STORE_SIGNED_PREKEYS, { keyPath: 'keyId' });
      }
      if (!db.objectStoreNames.contains(STORE_ONE_TIME_PREKEYS)) {
        db.createObjectStore(STORE_ONE_TIME_PREKEYS, { keyPath: 'keyId' });
      }
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        db.createObjectStore(STORE_SESSIONS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_PEERS)) {
        db.createObjectStore(STORE_PEERS, { keyPath: 'peerId' });
      }
      if (!db.objectStoreNames.contains(STORE_SENDER_KEYS)) {
        const senderKeys = db.createObjectStore(STORE_SENDER_KEYS, { keyPath: 'id' });
        senderKeys.createIndex('distributionId', 'distributionId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_OUTGOING)) {
        const outgoing = db.createObjectStore(STORE_OUTGOING, { keyPath: 'clientMessageId' });
        outgoing.createIndex('chatId', 'chatId', { unique: false });
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });

export const deleteDatabase = (name: string = DB_NAME): Promise<void> =>
  new Promise((resolve, reject) => {
    const drop = indexedDB.deleteDatabase(name);
    drop.onsuccess = () => resolve();
    drop.onerror = () => reject(drop.error);
    drop.onblocked = () => resolve();
  });

// --- ratchet state codec ---------------------------------------------------

/**
 * Ratchet state contains `Uint8Array`s nested in objects and arrays. We encode to JSON
 * with tagged byte arrays rather than relying on structured clone, because the value is
 * sealed as bytes anyway and an explicit codec is far easier to reason about.
 */
const encodeState = (state: RatchetState): Uint8Array =>
  utf8(
    JSON.stringify(state, (_key, value) =>
      value instanceof Uint8Array ? { $bytes: toBase64(value) } : value,
    ),
  );

const decodeState = (bytes: Uint8Array): RatchetState =>
  JSON.parse(new TextDecoder().decode(bytes), (_key, value) => {
    if (value && typeof value === 'object' && typeof (value as { $bytes?: string }).$bytes === 'string') {
      return fromBase64((value as { $bytes: string }).$bytes);
    }
    return value;
  }) as RatchetState;

/** One sender chain per (group, member). */
export const senderKeyId = (distributionId: string, senderId: string): string =>
  distributionId + '/' + senderId;

/**
 * Sessions are keyed by peer *and* peer identity key. Keying by peer alone means that
 * when someone re-registers, the stale session keeps producing ciphertext nobody can
 * read -- which is exactly the failure in the implementation being replaced.
 */
export const sessionKey = (peerId: string, peerIdentityKey: Uint8Array): string =>
  peerId + ':' + toBase64(peerIdentityKey);

// --- the store -------------------------------------------------------------

export type PeerIdentityRecord = {
  peerId: string;
  identityKey: Uint8Array;
  trusted: boolean;
  firstSeen: number;
  lastSeen: number;
};

export class CryptoStore {
  private readonly db: IDBDatabase;
  private masterKey: Uint8Array | null;

  private constructor(db: IDBDatabase, masterKey: Uint8Array) {
    this.db = db;
    this.masterKey = masterKey;
  }

  /**
   * Derive the vault key from the local passphrase, creating the vault on first use.
   *
   * Throws on a wrong passphrase rather than failing later with an opaque decryption
   * error somewhere deep in the ratchet.
   */
  /** This installation's stable device id, created on first unlock. */
  async deviceId(): Promise<string> {
    const existing = await this.storedDeviceId();
    if (existing) return existing;

    // Generated locally and never regenerated: it is what ties this browser profile's
    // ratchets to a row the server can address envelopes to.
    const deviceId = crypto.randomUUID();
    const tx = this.db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put({ id: 'device', deviceId });
    await transactionDone(tx);

    return deviceId;
  }

  async storedDeviceId(): Promise<string | null> {
    const readTx = this.db.transaction(STORE_META, 'readonly');
    const existing = (await request(readTx.objectStore(STORE_META).get('device'))) as
      | { id: string; deviceId: string }
      | undefined;
    return typeof existing?.deviceId === 'string' ? existing.deviceId : null;
  }

  /** Serialize stateful work from tabs sharing this account/device database. */
  async withExclusiveLock<T>(resource: string, task: () => Promise<T>): Promise<T> {
    if (typeof navigator === 'undefined' || !navigator.locks) {
      throw new Error(
        'This browser cannot safely coordinate a shared encryption vault across tabs. Use a browser with Web Locks over localhost or HTTPS.',
      );
    }
    const lockName = `walkerchat:${this.db.name}:${resource}`;
    return navigator.locks.request(lockName, { mode: 'exclusive' }, task);
  }

  static async hasVault(databaseName?: string): Promise<boolean> {
    const db = await openDatabase(databaseName);
    try {
      const tx = db.transaction(STORE_META, 'readonly');
      return Boolean(await request(tx.objectStore(STORE_META).get('vault')));
    } finally {
      db.close();
    }
  }

  /**
   * Copy a legacy username-named vault into the stable account namespace.
   * The caller must first confirm its device id and public identity key against the
   * authenticated account's server device directory. The source database is never
   * modified or deleted by this operation.
   */
  async migrateToAccount(databaseName: string, accountId: string): Promise<CryptoStore> {
    if (!accountId || databaseName === this.db.name) {
      throw new Error('Invalid local vault migration target.');
    }
    if (!this.masterKey) throw new Error('Key vault is locked.');
    const migrationKey = this.key().slice();

    try {
      return await this.withExclusiveLock(`migration:${databaseName}`, async () => {
      await this.verifyAllRecords();
      const sourceRecords = await readAllStores(this.db);
      const sourceMeta = sourceRecords.get(STORE_META) as Record<string, unknown>[];
      const sourceVault = sourceMeta.find((record) => record.id === 'vault') as
        | VaultRecord
        | undefined;
      const sourceOwner = sourceMeta.find((record) => record.id === 'owner') as
        | VaultOwnerRecord
        | undefined;
      if (!sourceVault || !(await this.storedDeviceId())) {
        throw new Error('The older local vault is incomplete and was left unchanged.');
      }
      if (sourceOwner && sourceOwner.accountId !== accountId) {
        throw new Error('The older local vault belongs to a different WalkerChat account.');
      }

      const target = await openDatabase(databaseName);
      try {
        const targetRecords = await readAllStores(target);
        const targetMeta = targetRecords.get(STORE_META) as Record<string, unknown>[];
        const priorMigration = targetMeta.find(
          (record) => record.id === 'namespace-migration',
        ) as MigrationRecord | undefined;
        if (priorMigration) {
          if (
            priorMigration.version !== 1 ||
            priorMigration.accountId !== accountId ||
            priorMigration.sourceDatabaseName !== this.db.name
          ) {
            throw new Error('The destination contains a different local vault migration.');
          }
          const migrated = new CryptoStore(target, migrationKey.slice());
          try {
            await migrated.verifyAllRecords(accountId);
            return migrated;
          } catch {
            // Keep the target connection open and retry a complete atomic copy from
            // the authenticated source. The source remains untouched either way.
            migrated.lock();
          }
        } else if (![...targetRecords.values()].every((records) => records.length === 0)) {
          throw new Error('The destination already contains local vault data.');
        }

        const needsVerifierUpgrade = sourceVault.vaultVersion === 1 || sourceVault.vaultVersion === undefined;
        const upgradedIv = needsVerifierUpgrade ? randomBytes(IV_LEN) : sourceVault.verifier.iv;
        const upgradedCiphertext = needsVerifierUpgrade
          ? await aeadSeal(this.key(), upgradedIv, VERIFIER_PLAINTEXT, new Uint8Array(0))
          : sourceVault.verifier.ciphertext;
        const upgradedVault: VaultRecord = {
          ...sourceVault,
          vaultVersion: VAULT_VERSION,
          kdfVersion: KDF_VERSION,
          recordVersion: RECORD_VERSION,
          verifier: { iv: upgradedIv, ciphertext: upgradedCiphertext },
        };
        const upgradedMeta = sourceMeta.filter((record) => record.id !== 'vault');
        upgradedMeta.push(upgradedVault as unknown as Record<string, unknown>);
        sourceRecords.set(STORE_META, upgradedMeta);

        const writeTx = target.transaction(ALL_STORES, 'readwrite');
        const writeDone = transactionDone(writeTx);
        ALL_STORES.forEach((name) => {
          const store = writeTx.objectStore(name);
          store.clear();
          const records = sourceRecords.get(name) ?? [];
          records.forEach((record) => store.put(record));
        });
        const meta = writeTx.objectStore(STORE_META);
        meta.put({ id: 'owner', accountId });
        meta.put({
          id: 'namespace-migration',
          version: 1,
          accountId,
          sourceDatabaseName: this.db.name,
        } satisfies MigrationRecord);
        await writeDone;

        const migrated = new CryptoStore(target, migrationKey.slice());
        try {
          await migrated.verifyAllRecords(accountId);
          return migrated;
        } catch (error) {
          migrated.close();
          throw new Error(
            'The copied local vault could not be verified. The older vault is unchanged; retry the migration or start a separate device vault.',
            { cause: error },
          );
        }
      } catch (error) {
        target.close();
        throw error;
      }
      });
    } finally {
      wipe(migrationKey);
    }
  }

  /** Authenticate every sealed record before/after a namespace migration. */
  async verifyAllRecords(expectedAccountId?: string): Promise<void> {
    const records = await readAllStores(this.db);
    const meta = records.get(STORE_META) as Record<string, unknown>[];
    const vault = meta.find((record) => record.id === 'vault') as VaultRecord | undefined;
    const owner = meta.find((record) => record.id === 'owner') as
      | VaultOwnerRecord
      | undefined;
    if (!vault) throw new Error('Vault verifier is missing.');
    if (expectedAccountId && owner?.accountId !== expectedAccountId) {
      throw new Error('Vault account binding does not match.');
    }

    const verifier = await this.open(vault.verifier);
    const verifierText = (vault.vaultVersion ?? 1) === 1
      ? LEGACY_VERIFIER_PLAINTEXT
      : VERIFIER_PLAINTEXT;
    const verifierValid = constantTimeEqual(verifier, verifierText);
    wipe(verifier);
    if (!verifierValid) throw new Error('Vault verifier did not authenticate.');

    for (const storeName of [
      STORE_IDENTITY,
      STORE_SIGNED_PREKEYS,
      STORE_ONE_TIME_PREKEYS,
      STORE_SESSIONS,
      STORE_SENDER_KEYS,
      STORE_OUTGOING,
    ]) {
      for (const record of records.get(storeName) ?? []) {
        const wrapped = (record as { wrapped?: SealedBlob }).wrapped;
        if (!wrapped) throw new Error('A sealed vault record is incomplete.');
        const plaintext = await this.open(wrapped);
        // AES-GCM authentication is sufficient to validate the copy. Parsing these
        // plaintexts would create extra JS strings/arrays containing key material.
        wipe(plaintext);
      }
    }
  }

  static async unlock(
    passphrase: string,
    options: {
      databaseName?: string;
      accountId?: string;
      iterations?: number;
      deferVaultUpgrade?: boolean;
    } = {},
  ): Promise<CryptoStore> {
    const db = await openDatabase(options.databaseName);
    try {
      const readTx = db.transaction(STORE_META, 'readonly');
      const done = transactionDone(readTx);
      const meta = readTx.objectStore(STORE_META);
      const [existing, owner] = await Promise.all([
        request(meta.get('vault')) as Promise<VaultRecord | undefined>,
        request(meta.get('owner')) as Promise<VaultOwnerRecord | undefined>,
      ]);
      await done;

      if (options.accountId && owner && owner.accountId !== options.accountId) {
        throw new Error('This local vault belongs to a different WalkerChat account.');
      }
      if (options.accountId && existing && !owner) {
        throw new Error('This older vault must be verified before it can be opened here.');
      }

      if (existing) {
        const vaultVersion = existing.vaultVersion ?? 1;
        const kdfVersion = existing.kdfVersion ?? 1;
        const recordVersion = existing.recordVersion ?? 1;
        if (
          !Number.isInteger(existing.iterations) ||
          existing.iterations < 1 ||
          existing.iterations > MAX_PBKDF2_ITERATIONS ||
          !(existing.salt instanceof Uint8Array) ||
          existing.salt.length !== 16 ||
          kdfVersion !== KDF_VERSION ||
          recordVersion !== RECORD_VERSION ||
          ![1, VAULT_VERSION].includes(vaultVersion) ||
          !(existing.verifier?.iv instanceof Uint8Array) ||
          existing.verifier.iv.length !== IV_LEN ||
          !(existing.verifier.ciphertext instanceof Uint8Array)
        ) {
          throw new Error('This local vault uses an unsupported or damaged format.');
        }

        const masterKey = await deriveMasterKey(passphrase, existing.salt, existing.iterations);
        try {
          const verifier = await aeadOpen(
            masterKey,
            existing.verifier.iv,
            existing.verifier.ciphertext,
            new Uint8Array(0),
          );
          const expected = vaultVersion === 1 ? LEGACY_VERIFIER_PLAINTEXT : VERIFIER_PLAINTEXT;
          const valid = constantTimeEqual(verifier, expected);
          wipe(verifier);
          if (!valid) throw new Error('Vault verifier mismatch.');
        } catch {
          wipe(masterKey);
          throw new Error('Incorrect passphrase or damaged local vault.');
        }

        if (
          !options.deferVaultUpgrade &&
          (vaultVersion === 1 || existing.kdfVersion === undefined)
        ) {
          const iv = randomBytes(IV_LEN);
          const ciphertext = await aeadSeal(masterKey, iv, VERIFIER_PLAINTEXT, new Uint8Array(0));
          const writeTx = db.transaction(STORE_META, 'readwrite');
          writeTx.objectStore(STORE_META).put({
            ...existing,
            vaultVersion: VAULT_VERSION,
            kdfVersion: KDF_VERSION,
            recordVersion: RECORD_VERSION,
            verifier: { iv, ciphertext },
          });
          await transactionDone(writeTx);
        }
        return new CryptoStore(db, masterKey);
      }

      if (!(await isDatabaseEmpty(db))) {
        throw new Error('This local vault is incomplete. Its records have been preserved.');
      }
      if (passphrase.length < VAULT_PASSPHRASE_MIN_LENGTH) {
        throw new Error(
          `Choose a vault passphrase with at least ${VAULT_PASSPHRASE_MIN_LENGTH} characters.`,
        );
      }

      const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
      if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_PBKDF2_ITERATIONS) {
        throw new Error('The configured vault key-derivation cost is invalid.');
      }
      const salt = randomBytes(16);
      const masterKey = await deriveMasterKey(passphrase, salt, iterations);
      const iv = randomBytes(IV_LEN);
      const ciphertext = await aeadSeal(masterKey, iv, VERIFIER_PLAINTEXT, new Uint8Array(0));

      const writeTx = db.transaction(STORE_META, 'readwrite');
      const writeMeta = writeTx.objectStore(STORE_META);
      writeMeta.put({
        id: 'vault',
        salt,
        iterations,
        verifier: { iv, ciphertext },
        vaultVersion: VAULT_VERSION,
        kdfVersion: KDF_VERSION,
        recordVersion: RECORD_VERSION,
      });
      if (options.accountId) writeMeta.put({ id: 'owner', accountId: options.accountId });
      await transactionDone(writeTx);
      return new CryptoStore(db, masterKey);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private key(): Uint8Array {
    if (!this.masterKey) {
      throw new Error('Key vault is locked.');
    }
    return this.masterKey;
  }

  private async seal(plaintext: Uint8Array): Promise<SealedBlob> {
    const iv = randomBytes(IV_LEN);
    return { iv, ciphertext: await aeadSeal(this.key(), iv, plaintext, new Uint8Array(0)) };
  }

  private open(blob: SealedBlob): Promise<Uint8Array> {
    return aeadOpen(this.key(), blob.iv, blob.ciphertext, new Uint8Array(0));
  }

  // --- identity ------------------------------------------------------------

  async saveIdentity(identity: IdentityKeyPair): Promise<void> {
    const wrapped = await this.seal(identity.privateKey);

    const tx = this.db.transaction(STORE_IDENTITY, 'readwrite');
    tx.objectStore(STORE_IDENTITY).put({ id: 'self', publicKey: identity.publicKey, wrapped });
    await transactionDone(tx);
  }

  async loadIdentity(): Promise<IdentityKeyPair | null> {
    const tx = this.db.transaction(STORE_IDENTITY, 'readonly');
    const record = (await request(tx.objectStore(STORE_IDENTITY).get('self'))) as
      | { publicKey: Uint8Array; wrapped: SealedBlob }
      | undefined;
    if (!record) {
      return null;
    }
    return { publicKey: record.publicKey, privateKey: await this.open(record.wrapped) };
  }

  // --- signed prekeys ------------------------------------------------------

  async saveSignedPreKey(signedPreKey: SignedPreKey): Promise<void> {
    const wrapped = await this.seal(signedPreKey.keyPair.privateKey);

    const tx = this.db.transaction(STORE_SIGNED_PREKEYS, 'readwrite');
    tx.objectStore(STORE_SIGNED_PREKEYS).put({
      keyId: signedPreKey.keyId,
      publicKey: signedPreKey.keyPair.publicKey,
      signature: signedPreKey.signature,
      createdAt: signedPreKey.createdAt,
      wrapped,
    });
    await transactionDone(tx);
  }

  async loadSignedPreKey(keyId: string): Promise<SignedPreKey | null> {
    const tx = this.db.transaction(STORE_SIGNED_PREKEYS, 'readonly');
    const record = (await request(tx.objectStore(STORE_SIGNED_PREKEYS).get(keyId))) as
      | {
          keyId: string;
          publicKey: Uint8Array;
          signature: Uint8Array;
          createdAt: number;
          wrapped: SealedBlob;
        }
      | undefined;
    if (!record) {
      return null;
    }
    return {
      keyId: record.keyId,
      keyPair: { publicKey: record.publicKey, privateKey: await this.open(record.wrapped) },
      signature: record.signature,
      createdAt: record.createdAt,
    };
  }

  async listSignedPreKeyIds(): Promise<string[]> {
    const tx = this.db.transaction(STORE_SIGNED_PREKEYS, 'readonly');
    return (await request(tx.objectStore(STORE_SIGNED_PREKEYS).getAllKeys())) as string[];
  }

  /**
   * Drop rotated-out signed prekeys, keeping the newest `keep`.
   *
   * Old private keys have to outlive rotation for a while: a message sent against the
   * previous prekey is still in flight and still has to decrypt.
   */
  async pruneSignedPreKeys(keep: number): Promise<number> {
    const readTx = this.db.transaction(STORE_SIGNED_PREKEYS, 'readonly');
    const records = (await request(readTx.objectStore(STORE_SIGNED_PREKEYS).getAll())) as {
      keyId: string;
      createdAt: number;
    }[];

    const doomed = records
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(keep)
      .map((record) => record.keyId);

    if (doomed.length === 0) {
      return 0;
    }

    const tx = this.db.transaction(STORE_SIGNED_PREKEYS, 'readwrite');
    const store = tx.objectStore(STORE_SIGNED_PREKEYS);
    doomed.forEach((keyId) => store.delete(keyId));
    await transactionDone(tx);
    return doomed.length;
  }

  // --- one-time prekeys ----------------------------------------------------

  async saveOneTimePreKeys(oneTimePreKeys: OneTimePreKey[]): Promise<void> {
    // Seal everything first; the transaction below must not await anything.
    const records = await Promise.all(
      oneTimePreKeys.map(async (preKey) => ({
        keyId: preKey.keyId,
        publicKey: preKey.keyPair.publicKey,
        wrapped: await this.seal(preKey.keyPair.privateKey),
      })),
    );

    const tx = this.db.transaction(STORE_ONE_TIME_PREKEYS, 'readwrite');
    const store = tx.objectStore(STORE_ONE_TIME_PREKEYS);
    records.forEach((record) => store.put(record));
    await transactionDone(tx);
  }

  /** Fetch and delete a one-time prekey. Returns null if it was already consumed. */
  async takeOneTimePreKey(keyId: string): Promise<OneTimePreKey | null> {
    const consumeTx = this.db.transaction(STORE_ONE_TIME_PREKEYS, 'readwrite');
    const consumeDone = transactionDone(consumeTx);
    const store = consumeTx.objectStore(STORE_ONE_TIME_PREKEYS);
    let record:
      | { keyId: string; publicKey: Uint8Array; wrapped: SealedBlob }
      | undefined;
    const get = store.get(keyId);
    get.onsuccess = () => {
      record = get.result;
      if (record) store.delete(keyId);
    };
    await consumeDone;
    if (!record) {
      return null;
    }

    // The IndexedDB delete is committed before WebCrypto runs. Two tabs cannot both
    // receive the same private prekey, even if authentication later detects damage.
    const privateKey = await this.open(record.wrapped);

    return { keyId: record.keyId, keyPair: { publicKey: record.publicKey, privateKey } };
  }

  /** Drives replenishment: the server should never run the pool dry. */
  async countOneTimePreKeys(): Promise<number> {
    const tx = this.db.transaction(STORE_ONE_TIME_PREKEYS, 'readonly');
    return request(tx.objectStore(STORE_ONE_TIME_PREKEYS).count());
  }

  // --- sessions ------------------------------------------------------------

  async saveSession(peerId: string, peerIdentityKey: Uint8Array, state: RatchetState): Promise<void> {
    const encoded = encodeState(state);
    let wrapped: SealedBlob;
    try {
      wrapped = await this.seal(encoded);
    } finally {
      wipe(encoded);
    }

    const tx = this.db.transaction(STORE_SESSIONS, 'readwrite');
    tx.objectStore(STORE_SESSIONS).put({
      id: sessionKey(peerId, peerIdentityKey),
      peerId,
      wrapped,
    });
    await transactionDone(tx);
  }

  async loadSession(peerId: string, peerIdentityKey: Uint8Array): Promise<RatchetState | null> {
    const tx = this.db.transaction(STORE_SESSIONS, 'readonly');
    const record = (await request(
      tx.objectStore(STORE_SESSIONS).get(sessionKey(peerId, peerIdentityKey)),
    )) as { wrapped: SealedBlob } | undefined;
    if (!record) {
      return null;
    }
    const encoded = await this.open(record.wrapped);
    try {
      return decodeState(encoded);
    } finally {
      wipe(encoded);
    }
  }

  async deleteSession(peerId: string, peerIdentityKey: Uint8Array): Promise<void> {
    const tx = this.db.transaction(STORE_SESSIONS, 'readwrite');
    tx.objectStore(STORE_SESSIONS).delete(sessionKey(peerId, peerIdentityKey));
    await transactionDone(tx);
  }

  // --- sender keys (groups) ------------------------------------------------

  /**
   * Persist one sender chain.
   *
   * Sealed like sessions are: a sender key reads every message that member sends to the
   * group until they rotate, so it is exactly as sensitive as a ratchet root key.
   */
  async saveSenderKey(state: SenderKeyState): Promise<void> {
    const encoded = utf8(
      JSON.stringify(state, (_key, value) =>
        value instanceof Uint8Array ? { $bytes: toBase64(value) } : value,
      ),
    );
    let wrapped: SealedBlob;
    try {
      wrapped = await this.seal(encoded);
    } finally {
      wipe(encoded);
    }

    const tx = this.db.transaction(STORE_SENDER_KEYS, 'readwrite');
    tx.objectStore(STORE_SENDER_KEYS).put({
      id: senderKeyId(state.distributionId, state.senderId),
      distributionId: state.distributionId,
      wrapped,
    });
    await transactionDone(tx);
  }

  async loadSenderKey(
    distributionId: string,
    senderId: string,
  ): Promise<SenderKeyState | null> {
    const tx = this.db.transaction(STORE_SENDER_KEYS, 'readonly');
    const record = (await request(
      tx.objectStore(STORE_SENDER_KEYS).get(senderKeyId(distributionId, senderId)),
    )) as { wrapped: SealedBlob } | undefined;
    if (!record) {
      return null;
    }

    const bytes = await this.open(record.wrapped);
    try {
      return JSON.parse(new TextDecoder().decode(bytes), (_key, value) => {
        if (
          value &&
          typeof value === 'object' &&
          typeof (value as { $bytes?: string }).$bytes === 'string'
        ) {
          return fromBase64((value as { $bytes: string }).$bytes);
        }
        return value;
      }) as SenderKeyState;
    } finally {
      wipe(bytes);
    }
  }

  /**
   * Drop every sender chain for a group.
   *
   * Used when membership changes: everyone rotates, so the old chains are dead and
   * keeping them around only preserves keys a departed member also holds.
   */
  async clearSenderKeys(distributionId: string): Promise<void> {
    // A group's chains live under its bare id (epoch 0) and under `<id>@<epoch>` for later
    // epochs, so one range covers every epoch. Group ids are fixed-length UUIDs, so no
    // other group's scope can fall inside it.
    const readTx = this.db.transaction(STORE_SENDER_KEYS, 'readonly');
    const ids = (
      (await request(
        readTx
          .objectStore(STORE_SENDER_KEYS)
          .index('distributionId')
          .getAllKeys(IDBKeyRange.bound(distributionId, `${distributionId}@\uffff`)),
      )) as string[]
    ).filter((id) => id.startsWith(`${distributionId}/`) || id.startsWith(`${distributionId}@`));

    if (ids.length === 0) {
      return;
    }

    const tx = this.db.transaction(STORE_SENDER_KEYS, 'readwrite');
    const store = tx.objectStore(STORE_SENDER_KEYS);
    ids.forEach((id) => store.delete(id));
    await transactionDone(tx);
  }

  // --- outgoing message log ------------------------------------------------

  /**
   * Keep our own sent plaintext.
   *
   * A ratchet encrypts to the *recipient's* chain, so a sender genuinely cannot decrypt
   * their own ciphertext -- not on reload, not ever. Reading back your own history
   * therefore requires keeping a local copy, which is why this exists. It is sealed
   * under the vault key like everything else.
   */
  async saveOutgoingMessage(
    clientMessageId: string,
    chatId: string,
    plaintext: string,
  ): Promise<void> {
    const bytes = utf8(plaintext);
    let wrapped: SealedBlob;
    try {
      wrapped = await this.seal(bytes);
    } finally {
      wipe(bytes);
    }

    const tx = this.db.transaction(STORE_OUTGOING, 'readwrite');
    tx.objectStore(STORE_OUTGOING).put({ clientMessageId, chatId, wrapped });
    await transactionDone(tx);
  }

  /** Our sent plaintext for one message, or null if this device did not send it. */
  async loadOutgoingMessage(clientMessageId: string): Promise<string | null> {
    const tx = this.db.transaction(STORE_OUTGOING, 'readonly');
    const record = (await request(tx.objectStore(STORE_OUTGOING).get(clientMessageId))) as
      | { wrapped: SealedBlob }
      | undefined;
    if (!record) {
      return null;
    }
    const plaintext = await this.open(record.wrapped);
    try {
      return new TextDecoder().decode(plaintext);
    } finally {
      wipe(plaintext);
    }
  }

  /** Every message this device sent in one chat, keyed by client message id. */
  async loadOutgoingMessages(chatId: string): Promise<Map<string, string>> {
    const tx = this.db.transaction(STORE_OUTGOING, 'readonly');
    const records = (await request(
      tx.objectStore(STORE_OUTGOING).index('chatId').getAll(chatId),
    )) as { clientMessageId: string; wrapped: SealedBlob }[];

    const entries = await Promise.all(
      records.map(async (record) => {
        const plaintext = await this.open(record.wrapped);
        try {
          return [record.clientMessageId, new TextDecoder().decode(plaintext)] as const;
        } finally {
          wipe(plaintext);
        }
      }),
    );
    return new Map(entries);
  }

  // --- peer trust ----------------------------------------------------------

  /**
   * Record the identity key we have seen for a peer.
   *
   * Returns `changed: true` when the key differs from the one already on file. That is
   * the signal the UI needs for a "safety number changed" warning -- without it, a
   * server swapping keys is completely invisible.
   */
  async rememberPeerIdentity(
    peerId: string,
    identityKey: Uint8Array,
  ): Promise<{ changed: boolean; previous: PeerIdentityRecord | null }> {
    const readTx = this.db.transaction(STORE_PEERS, 'readonly');
    const previous = ((await request(readTx.objectStore(STORE_PEERS).get(peerId))) ??
      null) as PeerIdentityRecord | null;

    const changed =
      previous !== null && toBase64(previous.identityKey) !== toBase64(identityKey);
    const now = Date.now();

    const tx = this.db.transaction(STORE_PEERS, 'readwrite');
    tx.objectStore(STORE_PEERS).put({
      peerId,
      identityKey,
      // A changed key resets trust: the previous verification was of a different key.
      trusted: previous && !changed ? previous.trusted : false,
      firstSeen: previous ? previous.firstSeen : now,
      lastSeen: now,
    });
    await transactionDone(tx);

    return { changed, previous };
  }

  /**
   * Every device we have seen for a user.
   *
   * Peer ids are `userId:deviceId`, so a prefix range collects one user's installations.
   * Safety numbers are computed over the whole set: verifying one device of an account
   * says nothing about the others.
   */
  async loadPeerIdentitiesForUser(userId: string): Promise<PeerIdentityRecord[]> {
    const tx = this.db.transaction(STORE_PEERS, 'readonly');
    const range = IDBKeyRange.bound(userId + ':', userId + ':￿');
    const records = (await request(
      tx.objectStore(STORE_PEERS).getAll(range),
    )) as PeerIdentityRecord[];

    return records.sort((left, right) => left.peerId.localeCompare(right.peerId));
  }

  async loadPeerIdentity(peerId: string): Promise<PeerIdentityRecord | null> {
    const tx = this.db.transaction(STORE_PEERS, 'readonly');
    return ((await request(tx.objectStore(STORE_PEERS).get(peerId))) ??
      null) as PeerIdentityRecord | null;
  }

  /** Mark a peer verified after an out-of-band safety number comparison. */
  async setPeerTrusted(peerId: string, trusted: boolean): Promise<void> {
    const existing = await this.loadPeerIdentity(peerId);
    if (!existing) {
      throw new Error('Cannot set trust for an unknown peer: ' + peerId);
    }

    const tx = this.db.transaction(STORE_PEERS, 'readwrite');
    tx.objectStore(STORE_PEERS).put({ ...existing, trusted });
    await transactionDone(tx);
  }

  // --- lifecycle -----------------------------------------------------------

  /** Forget the vault key. Everything on disk stays, but becomes unreadable. */
  lock(): void {
    if (this.masterKey) {
      wipe(this.masterKey);
      this.masterKey = null;
    }
  }

  /** Remove local vault records and forget the key. Account sign-out does not call this. */
  async clear(): Promise<void> {
    const tx = this.db.transaction(ALL_STORES, 'readwrite');
    ALL_STORES.forEach((name) => tx.objectStore(name).clear());
    await transactionDone(tx);
    this.lock();
  }

  close(): void {
    this.lock();
    this.db.close();
  }
}

const deriveMasterKey = async (
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> => {
  const material = await crypto.subtle.importKey('raw', utf8(passphrase) as BufferSource, 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    256,
  );
  return new Uint8Array(bits);
};
