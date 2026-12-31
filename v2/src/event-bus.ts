import type { SpurEvent } from "./event-sources/types.js";
import { writeStderr } from "./io.js";

export class EventBus<E = SpurEvent> {
  private readonly listeners = new Set<(event: E) => void>();

  subscribe(listener: (event: E) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  hasListeners(): boolean {
    return this.listeners.size > 0;
  }

  emit(event: E): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeStderr(`[spur:event-bus] listener failed: ${message}`);
      }
    }
  }
}
