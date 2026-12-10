/** One registered stream; `onClose` is set once the stream can say goodbye itself. */
export interface OpenStream {
  signal: AbortSignal;
  /** Called by `closeAll(key, true)` instead of aborting `signal`: the stream writes its goodbye and ends. */
  onClose?: () => void;
  done(): void;
}

/**
 * Open event streams per key (a member in a room, or a room), so taking that access away can end them at once. A stream
 * that is still being opened has no `onClose` yet: it is aborted, and so never writes a snapshot.
 */
export class StreamRegistry {
  private open_ = new Map<string, Set<{ controller: AbortController; stream: OpenStream }>>();

  /** Register a stream; `done()` when it ends. `signal` aborts when the key is closed. */
  open(key: string): OpenStream {
    const controller = new AbortController();
    let set = this.open_.get(key);
    if (set === undefined) this.open_.set(key, (set = new Set()));
    const entry = {
      controller,
      stream: {
        signal: controller.signal,
        done: () => {
          const s = this.open_.get(key);
          s?.delete(entry);
          if (s?.size === 0) this.open_.delete(key);
        },
      } as OpenStream,
    };
    set.add(entry);
    return entry.stream;
  }

  /** End every stream of `key`: with `graceful`, those that can ask to be closed politely do; the rest are aborted. */
  closeAll(key: string, graceful = false): void {
    const entries = [...(this.open_.get(key) ?? [])];
    this.open_.delete(key);
    for (const { controller, stream } of entries) {
      if (graceful && stream.onClose !== undefined) stream.onClose();
      else controller.abort();
    }
  }

  /** `closeAll` for every key `pred` accepts. */
  closeMatching(pred: (key: string) => boolean, graceful = false): void {
    for (const key of [...this.open_.keys()]) if (pred(key)) this.closeAll(key, graceful);
  }
}

/** The key of the streams user `userId` has open on room `slug` (neither contains a slash). */
export const memberStreamKey = (userId: string, slug: string) => `${userId}/${slug}`;

/** Matches every key of `memberStreamKey(userId, *)`. */
export const ofUser = (userId: string) => (key: string) => key.startsWith(`${userId}/`);
