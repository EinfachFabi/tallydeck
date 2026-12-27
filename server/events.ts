/**
 * Lightweight in-process event bus used to push real-time updates to connected browsers via SSE.
 * Replaces 30s/60s client polling loops with instant server-pushed notifications.
 */

export type AppEventType = 'feeds' | 'items' | 'twitch' | 'anime' | 'cinema' | 'topics' | 'settings';

export interface AppEvent {
  type: AppEventType;
  ts: number;
  detail?: Record<string, unknown>;
}

export type AppEventListener = (event: AppEvent) => void;

export interface EventBus {
  emit: (type: AppEventType, detail?: Record<string, unknown>) => void;
  subscribe: (listener: AppEventListener) => () => void;
  clientCount: () => number;
}

export function createEventBus(): EventBus {
  const listeners = new Set<AppEventListener>();

  return {
    emit(type, detail) {
      const event: AppEvent = { type, ts: Date.now(), detail };
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          /* isolate individual SSE client errors */
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clientCount() {
      return listeners.size;
    },
  };
}
