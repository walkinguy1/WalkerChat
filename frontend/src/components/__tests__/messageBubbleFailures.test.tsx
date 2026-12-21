// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MessageBubble } from '../MessageBubble';
import type { DisplayMessage } from '../../types/chat';

afterEach(cleanup);

const failed = (failure?: DisplayMessage['failure']): DisplayMessage => ({
  id: 'm1',
  clientMessageId: 'c1',
  senderId: 'alice',
  body: '',
  sentAt: '2026-12-20T10:00:00Z',
  state: 'failed',
  failure,
});

const bubble = (message: DisplayMessage) =>
  render(
    <MessageBubble
      message={message}
      isOwn={false}
      authorName="Alice"
      reactions={[]}
      currentUserId="bob"
      startsGroup
      endsGroup
      apiUrl="http://localhost"
      authToken={null}
      onOpenImage={vi.fn()}
      onReply={vi.fn()}
      onToggleReaction={vi.fn()}
    />,
  );

describe('a message that could not be read', () => {
  it('says it is waiting for a key while one is being requested', () => {
    bubble(failed('awaiting_key'));
    expect(screen.getByText(/Waiting for this member's new group key/)).toBeTruthy();
  });

  it('says what to do once asking has been given up on', () => {
    bubble(failed('key_unavailable'));
    expect(screen.getByText(/Key unavailable\. Ask them to open WalkerChat/)).toBeTruthy();
  });

  it('says plainly that a ciphertext did not decrypt', () => {
    bubble(failed('undecryptable'));
    expect(screen.getByText('This message could not be decrypted')).toBeTruthy();
  });

  it('is never an empty bubble', () => {
    for (const reason of ['awaiting_key', 'key_unavailable', 'undecryptable'] as const) {
      const { container, unmount } = bubble(failed(reason));
      expect(container.textContent?.trim().length).toBeGreaterThan(0);
      unmount();
    }
  });
});
