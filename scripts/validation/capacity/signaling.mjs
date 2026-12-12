// Track upgrades from construction, including attempts refused before a local
// WebSocket exists. Only a successful upgrade counts as a connected session.
export function trackSignaling() {
  const sockets = new Set();
  let rejected = 0;
  return {
    watch(socket) {
      sockets.add(socket);
      let established = socket.readyState === socket.OPEN;
      if (!established)
        socket.once("open", () => {
          established = true;
        });
      socket.once("close", () => {
        sockets.delete(socket);
        if (!established) rejected++;
      });
    },
    // Wait for in-flight reconnects to finish, including rejected upgrades.
    idle: () => sockets.size === 0,
    counts: () => ({
      open: [...sockets].filter((s) => s.readyState === s.OPEN).length,
      closing: [...sockets].filter((s) => s.readyState === s.CLOSING).length,
      connecting: [...sockets].filter((s) => s.readyState === s.CONNECTING)
        .length,
      rejected,
    }),
    terminate() {
      for (const socket of sockets) socket.terminate();
    },
  };
}
