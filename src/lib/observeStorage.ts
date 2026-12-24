import { ClientEvent, MatrixEventEvent, RoomEvent, RoomStateEvent, type MatrixEvent } from "matrix-js-sdk";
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
  const eventChanged = (event: MatrixEvent) => {
    if (!roomId || event.getRoomId() === roomId) void update();
  };
  const roomChanged = (room: { roomId?: string } | undefined) => {
    if (!roomId || room?.roomId === roomId) void update();
  };
  const decrypted = (event: MatrixEvent) => {
    // Refresh only events already held by sync. Decrypting an event fetched by
    // this refresh must not recursively trigger another refresh.
    const id = event.getId(), room = event.getRoomId();
    if (id && room && client?.getRoom(room)?.findEventById(id) === event) eventChanged(event);
  };
  // Subscribe to actual room/state/timeline/decryption changes rather than idle ClientEvent.Sync ticks.
  client?.on(RoomEvent.Timeline, eventChanged);
  client?.on(RoomEvent.Name, roomChanged);
  client?.on(RoomEvent.MyMembership, roomChanged);
  client?.on(RoomStateEvent.Events, eventChanged);
  client?.on(ClientEvent.Room, roomChanged);
  client?.on(MatrixEventEvent.Decrypted, decrypted);
  void update();
  return () => {
    stopped = true;
    client?.removeListener(RoomEvent.Timeline, eventChanged);
    client?.removeListener(RoomEvent.Name, roomChanged);
    client?.removeListener(RoomEvent.MyMembership, roomChanged);
    client?.removeListener(RoomStateEvent.Events, eventChanged);
    client?.removeListener(ClientEvent.Room, roomChanged);
    client?.removeListener(MatrixEventEvent.Decrypted, decrypted);
  };
}
