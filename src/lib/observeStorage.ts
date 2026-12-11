import { ClientEvent, RoomEvent, MatrixEventEvent, type MatrixEvent } from "matrix-js-sdk";
import type { TeleCryptIOStorage } from "@telecrypt-io/storage";

export function observeStorage(storage: TeleCryptIOStorage | null, refresh: () => Promise<void>, roomId?: string): () => void {
  const client = storage?.getClient();
  let stopped = false, running = false, dirty = false;
  const update = async () => {
    if (stopped) return;
    dirty = true;
    if (running) return;
    running = true;
    try {
      do { dirty = false; await refresh(); } while (dirty && !stopped);
    } finally { running = false; }
  };
  const changed = (event: MatrixEvent) => {
    if (!roomId || event.getRoomId() === roomId) void update();
  };
  const decrypted = (event: MatrixEvent) => {
    // Refresh only events already held by sync. Decrypting an event fetched by
    // this refresh must not recursively trigger another refresh.
    const id = event.getId(), room = event.getRoomId();
    if (id && room && client?.getRoom(room)?.findEventById(id) === event) changed(event);
  };
  const synced = () => { void update(); };
  client?.on(ClientEvent.Sync, synced);
  client?.on(RoomEvent.Timeline, changed);
  client?.on(MatrixEventEvent.Decrypted, decrypted);
  void update();
  return () => {
    stopped = true;
    client?.removeListener(ClientEvent.Sync, synced);
    client?.removeListener(RoomEvent.Timeline, changed);
    client?.removeListener(MatrixEventEvent.Decrypted, decrypted);
  };
}
