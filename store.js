(function () {
  const API = "/api";

  async function api(method, path, body, isBinary = false) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      if (isBinary) {
        opts.body = body;
        opts.headers["Content-Type"] = "application/octet-stream";
      } else {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
    }
    const res = await fetch(`${API}${path}`, opts);
    if (res.status === 404 && method === "GET") return null;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`API ${method} ${path} → ${res.status} ${text.slice(0, 120)}`);
    }
    if (isBinary && method === "GET") return res.blob();
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) return res.json();
    return res.blob();
  }

  async function getRecord(id) {
    return api("GET", `/records/${encodeURIComponent(id)}`);
  }

  async function putRecord(record) {
    return api("PUT", `/records/${encodeURIComponent(record.id)}`, record);
  }

  async function listRecords() {
    return [];
  }

  async function deleteRecord(id) {
    return api("DELETE", `/records/${encodeURIComponent(id)}`);
  }

  async function putAudio(id, blob) {
    return api("PUT", `/audio/${encodeURIComponent(id)}`, blob, true);
  }

  async function getAudioBlob(id) {
    if (!id) return null;
    try {
      return await api("GET", `/audio/${encodeURIComponent(id)}`, undefined, true);
    } catch {
      return null;
    }
  }

  async function getSession(id) {
    return api("GET", `/sessions/${encodeURIComponent(id)}`);
  }

  async function putSession(session) {
    return api("PUT", `/sessions/${encodeURIComponent(session.id)}`, session);
  }

  async function listSessions() {
    return (await api("GET", "/sessions")) || [];
  }

  async function deleteSession(id) {
    return api("DELETE", `/sessions/${encodeURIComponent(id)}`);
  }

  async function getCurrentSessionId() {
    const data = await api("GET", "/current-session");
    return data?.id || null;
  }

  async function setCurrentSessionId(id) {
    return api("PUT", "/current-session", { id });
  }

  async function clearAllSessions() {
    const sessions = await listSessions();
    await Promise.all(sessions.map((s) => deleteSession(s.id)));
  }

  window.RecordStore = {
    getRecord,
    putRecord,
    listRecords,
    deleteRecord,
    putAudio,
    getAudioBlob,
    getSession,
    putSession,
    listSessions,
    deleteSession,
    clearAllSessions,
    getCurrentSessionId,
    setCurrentSessionId,
  };
})();
