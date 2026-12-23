// Liveness for Docker: the server is up. (It still serves cached pages if the app is down.)
export const GET = () => new Response("ok", { headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
