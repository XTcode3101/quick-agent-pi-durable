/**
 * Who is online in each session, counted by open SSE connections: a name with several tabs open counts once, and
 * stays online until its last connection leaves.
 */
export class Presence {
  /** slug -> name -> open connections. */
  #rooms = new Map<string, Map<string, number>>();
  #subscribers = new Map<string, Set<(online: string[]) => void>>();

  /** Count one connection of `name` in `slug`. Returns the (idempotent) leave function. */
  join(slug: string, name: string): () => void {
    let room = this.#rooms.get(slug);
    if (room === undefined) this.#rooms.set(slug, (room = new Map()));
    const count = room.get(name) ?? 0;
    room.set(name, count + 1);
    if (count === 0) this.#notify(slug);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const r = this.#rooms.get(slug);
      const n = r?.get(name);
      if (r === undefined || n === undefined) return;
      if (n > 1) {
        r.set(name, n - 1);
        return;
      }
      r.delete(name);
      if (r.size === 0) this.#rooms.delete(slug);
      this.#notify(slug);
    };
  }

  /** Names online in `slug`, sorted. */
  online(slug: string): string[] {
    return [...(this.#rooms.get(slug)?.keys() ?? [])].sort();
  }

  /** Called with the new list each time someone comes online or goes offline in `slug`. */
  subscribe(slug: string, fn: (online: string[]) => void): () => void {
    let set = this.#subscribers.get(slug);
    if (set === undefined) this.#subscribers.set(slug, (set = new Set()));
    set.add(fn);
    return () => {
      const s = this.#subscribers.get(slug);
      if (s === undefined) return;
      s.delete(fn);
      if (s.size === 0) this.#subscribers.delete(slug);
    };
  }

  #notify(slug: string): void {
    const set = this.#subscribers.get(slug);
    if (set === undefined) return;
    const online = this.online(slug);
    for (const fn of [...set]) {
      try {
        fn([...online]);
      } catch (err) {
        console.error("[presence] subscriber failed:", err);
      }
    }
  }
}
