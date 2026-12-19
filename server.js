const express = require("express");
const path = require("path");
const store = require("./src/store");
const auth = require("./src/auth");
const oauth = require("./src/oauth");
const mail = require("./src/mail");
const scheduler = require("./src/scheduler");

const PORT = Number(process.env.PORT) || 18742;
const app = express();

app.use(express.json({ limit: "4mb" }));
app.use(express.static(path.join(__dirname, "public")));

store.load();
auth.initFromEnv();
scheduler.start();

// --- Auth Endpoints (Public) ---
app.get("/api/auth/status", (req, res) => {
  const initialized = auth.isInitialized();
  const session = auth.verifySessionFromRequest(req);
  res.json({
    ok: true,
    initialized,
    authenticated: Boolean(session),
    username: session ? session.username : null,
  });
});

app.post("/api/auth/setup", (req, res) => {
  try {
    const { username, password } = req.body || {};
    const admin = auth.setupAdmin(username, password);
    auth.setSessionCookie(res, admin.username, true);
    res.json({ ok: true, username: admin.username });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/auth/login", (req, res) => {
  const { username, password, remember = true } = req.body || {};
  if (!auth.isInitialized()) {
    return res.status(400).json({ ok: false, error: "请先初始化管理员账号" });
  }
  if (!auth.validateCredentials(username, password)) {
    return res.status(401).json({ ok: false, error: "账号或密码错误" });
  }
  const cleanUser = String(username).trim();
  auth.setSessionCookie(res, cleanUser, Boolean(remember));
  res.json({ ok: true, username: cleanUser });
});

app.post("/api/auth/logout", (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

// Protect all other /api routes
app.use("/api", auth.requireAuthMiddleware);

app.post("/api/auth/change-password", (req, res) => {
  try {
    const { currentPassword, newUsername, newPassword } = req.body || {};
    const updated = auth.changeCredentials({ currentPassword, newUsername, newPassword });
    auth.setSessionCookie(res, updated.username, true);
    res.json({ ok: true, username: updated.username });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

function serializeAccount(acc) {
  const nextMs = acc.nextRefreshAt ? Date.parse(acc.nextRefreshAt) : null;
  const daysRemaining = Number.isFinite(nextMs)
    ? Math.max(0, Math.ceil((nextMs - Date.now()) / (24 * 3600 * 1000)))
    : null;
  const groupIds = Array.isArray(acc.groupIds)
    ? acc.groupIds
    : acc.groupId
      ? [acc.groupId]
      : [];
  const groupTimestamps = acc.groupTimestamps && typeof acc.groupTimestamps === "object"
    ? acc.groupTimestamps
    : {};
  const resolvedGroups = groupIds
    .map((gid) => {
      const g = store.findGroup(gid);
      if (!g) return null;
      return {
        id: g.id,
        name: g.name,
        color: g.color,
        addedAt: groupTimestamps[gid] || acc.groupedAt || acc.importedAt || acc.createdAt,
      };
    })
    .filter(Boolean);
  const firstGroup = resolvedGroups[0] || null;

  return {
    id: acc.id,
    email: acc.email,
    clientId: acc.clientId,
    groupIds: resolvedGroups.map((g) => g.id),
    groups: resolvedGroups,
    groupTimestamps,
    groupId: firstGroup ? firstGroup.id : null,
    groupName: firstGroup ? firstGroup.name : null,
    groupColor: firstGroup ? firstGroup.color : null,
    note: acc.note || "",
    refreshTokenPreview: acc.refreshToken
      ? `${acc.refreshToken.slice(0, 16)}...${acc.refreshToken.slice(-8)}`
      : "",
    credentialLine: store.formatAccountLine(acc),
    scope: acc.scope || "",
    status: acc.status,
    lastError: acc.lastError,
    importedAt: acc.importedAt || acc.createdAt,
    groupedAt: acc.groupedAt || acc.importedAt || acc.createdAt,
    lastRefreshedAt: acc.lastRefreshedAt,
    nextRefreshAt: acc.nextRefreshAt,
    daysRemaining,
    lastFetchedAt: acc.lastFetchedAt,
    refreshCount: acc.refreshCount || 0,
    rotatedCount: acc.rotatedCount || 0,
    updatedAt: acc.updatedAt,
  };
}

// --- Groups ---
app.get("/api/groups", (req, res) => {
  const accounts = store.getAccounts();
  const groups = store.getGroups().map((g) => ({
    ...g,
    count: accounts.filter((a) => Array.isArray(a.groupIds) && a.groupIds.includes(g.id)).length,
  }));
  res.json({
    ok: true,
    groups,
    ungroupedCount: accounts.filter((a) => !a.groupIds || a.groupIds.length === 0).length,
    totalCount: accounts.length,
  });
});

app.post("/api/groups", (req, res) => {
  try {
    const { name, color } = req.body || {};
    const group = store.createGroup({ name, color });
    res.json({ ok: true, group });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.put("/api/groups/:id", (req, res) => {
  try {
    const { name, color } = req.body || {};
    const group = store.updateGroup(req.params.id, { name, color });
    if (!group) return res.status(404).json({ ok: false, error: "分组不存在" });
    res.json({ ok: true, group });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete("/api/groups/:id", (req, res) => {
  const ok = store.deleteGroup(req.params.id);
  if (!ok) return res.status(404).json({ ok: false, error: "分组不存在" });
  res.json({ ok: true });
});

// --- Accounts ---
app.get("/api/accounts", (req, res) => {
  res.json({
    ok: true,
    accounts: store
      .getAccounts()
      .slice()
      .sort((a, b) => Date.parse(b.groupedAt || b.importedAt || 0) - Date.parse(a.groupedAt || a.importedAt || 0))
      .map(serializeAccount),
  });
});

app.post("/api/accounts/import", async (req, res) => {
  const { text, verify = false, groupIds = null, groupId = null, note = "" } = req.body || {};
  const { parsed, errors } = store.parseAccountLines(text);
  if (parsed.length === 0) {
    return res.status(400).json({
      ok: false,
      error: "没有解析到有效账号",
      parseErrors: errors,
    });
  }

  const { added, updated, affected } = store.upsertAccounts(parsed, { groupIds, groupId, note });
  let verified = [];

  if (verify) {
    for (const acc of affected) {
      const r = await oauth.refreshStoredAccount(acc, "manual");
      verified.push({
        email: acc.email,
        ok: r.ok,
        rotated: Boolean(r.rotated),
        error: r.error || null,
      });
    }
  }

  res.json({
    ok: true,
    added,
    updated,
    parseErrors: errors,
    verified,
    accounts: store.getAccounts().map(serializeAccount),
  });
});

app.patch("/api/accounts/:id", (req, res) => {
  const { groupIds, addGroupIds, removeGroupIds, groupId, mode, note } = req.body || {};
  const updated = store.updateAccountMeta(req.params.id, {
    groupIds,
    addGroupIds,
    removeGroupIds,
    groupId,
    mode,
    note,
  });
  if (!updated) return res.status(404).json({ ok: false, error: "账号不存在" });
  res.json({ ok: true, account: serializeAccount(updated) });
});

app.delete("/api/accounts/:id", (req, res) => {
  const deleted = store.deleteAccount(req.params.id);
  if (deleted) {
    oauth.clearCache(req.params.id);
    return res.json({ ok: true });
  }
  res.status(404).json({ ok: false, error: "账号不存在" });
});

app.get("/api/accounts/export", (req, res) => {
  const groupId = req.query.groupId ? String(req.query.groupId) : null;
  const text = store.exportAccountsText(groupId);
  const count = text ? text.split("\n").length : 0;

  if (req.query.download === "1") {
    const dateStr = new Date().toISOString().slice(0, 10);
    const group = groupId && groupId !== "__ungrouped__" ? store.findGroup(groupId) : null;
    const suffix = group ? `-${group.name.replace(/[^\w\u4e00-\u9fa5-]/g, "_")}` : "";
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(`outlook-tokens${suffix}-${dateStr}.txt`)}`
    );
    return res.send(text);
  }
  res.json({ ok: true, text, count });
});

// --- Direct Mail Fetching ---
app.get("/api/mail/list", async (req, res) => {
  const { email, folder = "inbox", limit = 20, client_id, refresh_token } = req.query;
  const maxLimit = Math.max(1, Math.min(50, Number(limit) || 20));

  if (email && client_id && refresh_token) {
    const tokenRes = await oauth.requestTokenFromMicrosoft({
      clientId: String(client_id),
      refreshToken: String(refresh_token),
    });
    if (!tokenRes.ok) {
      return res.status(400).json({ ok: false, error: tokenRes.error });
    }
    const fetchRes = await mail.fetchMessagesForCredentials(
      { email: String(email), accessToken: tokenRes.accessToken, scope: tokenRes.scope },
      { folder: String(folder), limit: maxLimit }
    );
    if (!fetchRes.ok) {
      return res.status(502).json({ ok: false, error: fetchRes.error });
    }
    return res.json({
      ok: true,
      email,
      folder,
      protocol: fetchRes.protocol,
      new_refresh_token: tokenRes.refreshToken,
      count: fetchRes.messages.length,
      messages: fetchRes.messages,
    });
  }

  const acc = store.findAccount(email);
  if (!acc) {
    return res.status(404).json({ ok: false, error: "未找到该邮箱账号，请先导入" });
  }

  const fetchRes = await mail.fetchForStoredAccount(acc, {
    folder: String(folder),
    limit: maxLimit,
  });

  if (!fetchRes.ok) {
    return res.status(502).json({ ok: false, error: fetchRes.error });
  }

  res.json({
    ok: true,
    email: acc.email,
    folder,
    protocol: fetchRes.protocol,
    count: fetchRes.messages.length,
    messages: fetchRes.messages,
  });
});

app.get("/api/mail/latest", async (req, res) => {
  const { email, folder = "inbox", client_id, refresh_token } = req.query;

  if (email && client_id && refresh_token) {
    const tokenRes = await oauth.requestTokenFromMicrosoft({
      clientId: String(client_id),
      refreshToken: String(refresh_token),
    });
    if (!tokenRes.ok) {
      return res.status(400).json({ ok: false, error: tokenRes.error });
    }
    const fetchRes = await mail.fetchMessagesForCredentials(
      { email: String(email), accessToken: tokenRes.accessToken, scope: tokenRes.scope },
      { folder: String(folder), limit: 1 }
    );
    if (!fetchRes.ok) {
      return res.status(502).json({ ok: false, error: fetchRes.error });
    }
    const latest = fetchRes.messages[0] || null;
    return res.json({
      ok: true,
      email,
      folder,
      protocol: fetchRes.protocol,
      new_refresh_token: tokenRes.refreshToken,
      code: latest ? latest.code : null,
      message: latest,
    });
  }

  const acc = store.findAccount(email);
  if (!acc) {
    return res.status(404).json({ ok: false, error: "未找到该邮箱账号，请先导入" });
  }

  const fetchRes = await mail.fetchForStoredAccount(acc, {
    folder: String(folder),
    limit: 1,
  });
  if (!fetchRes.ok) {
    return res.status(502).json({ ok: false, error: fetchRes.error });
  }

  const latest = fetchRes.messages[0] || null;
  res.json({
    ok: true,
    email: acc.email,
    folder,
    protocol: fetchRes.protocol,
    code: latest ? latest.code : null,
    message: latest,
  });
});

// --- Token Refresh & Scheduler ---
app.post("/api/tokens/refresh", async (req, res) => {
  const { id, email, all } = req.body || {};

  if (all || (!id && !email)) {
    const summary = await scheduler.runRefreshAll("manual");
    return res.json({
      ok: true,
      summary,
      accounts: store.getAccounts().map(serializeAccount),
    });
  }

  const acc = store.findAccount(id || email);
  if (!acc) {
    return res.status(404).json({ ok: false, error: "账号不存在" });
  }

  const result = await oauth.refreshStoredAccount(acc, "manual");
  res.json({
    ok: result.ok,
    rotated: Boolean(result.rotated),
    error: result.error || null,
    account: serializeAccount(store.findAccount(acc.id)),
  });
});

app.get("/api/scheduler", (req, res) => {
  res.json({ ok: true, scheduler: scheduler.getStatus() });
});

app.put("/api/scheduler", (req, res) => {
  const { enabled, intervalDays } = req.body || {};
  store.updateScheduler({ enabled, intervalDays });
  res.json({ ok: true, scheduler: scheduler.getStatus() });
});

app.get("/api/logs", (req, res) => {
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
  res.json({ ok: true, logs: store.getLogs(limit) });
});

// --- API Key Management (for Web UI) ---
app.get("/api/auth/api-key", (req, res) => {
  const info = auth.getApiKeyInfo();
  res.json({ ok: true, ...info });
});

app.post("/api/auth/api-key/rotate", (req, res) => {
  try {
    const apiKey = auth.rotateApiKey();
    res.json({ ok: true, apiKey, fromEnv: false });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// =========================================================================
// External Project Integration API (/api/v1/*)
// Auth: Header "X-API-Key: <key>" or "Authorization: Bearer <key>"
// =========================================================================

function parseSinceTimestamp(since) {
  if (!since) return null;
  const num = Number(since);
  if (Number.isFinite(num) && num > 0) {
    // Seconds vs milliseconds
    return num < 1e12 ? num * 1000 : num;
  }
  const parsed = Date.parse(String(since));
  return Number.isFinite(parsed) ? parsed : null;
}

function filterFetchedMessages(messages, { from, subject, since, onlyCode } = {}) {
  const fromKey = String(from || "").trim().toLowerCase();
  const subjKey = String(subject || "").trim().toLowerCase();
  const sinceMs = parseSinceTimestamp(since);
  const needCode = onlyCode === "1" || onlyCode === "true" || onlyCode === true;

  return (messages || []).filter((m) => {
    if (fromKey && !String(m.from || "").toLowerCase().includes(fromKey)) return false;
    if (subjKey && !String(m.subject || "").toLowerCase().includes(subjKey)) return false;
    if (sinceMs !== null) {
      const msgMs = Date.parse(m.date);
      if (Number.isFinite(msgMs) && msgMs < sinceMs) return false;
    }
    if (needCode && !m.code && !m.actionLink) return false;
    return true;
  });
}

function serializeV1Mailbox(acc, includePassword = false) {
  const base = serializeAccount(acc);
  const out = {
    id: base.id,
    email: base.email,
    groupIds: base.groupIds,
    groups: base.groups,
    groupId: base.groupId,
    groupName: base.groupName,
    groupColor: base.groupColor,
    note: base.note,
    status: base.status,
    daysRemaining: base.daysRemaining,
    importedAt: base.importedAt,
    groupedAt: base.groupedAt,
    lastRefreshedAt: base.lastRefreshedAt,
    nextRefreshAt: base.nextRefreshAt,
  };
  if (includePassword) {
    out.password = acc.password || "";
  }
  return out;
}

// 1. Project Groups
app.get("/api/v1/groups", (req, res) => {
  const accounts = store.getAccounts();
  const groups = store.getGroups().map((g) => ({
    ...g,
    count: accounts.filter((a) => Array.isArray(a.groupIds) && a.groupIds.includes(g.id)).length,
  }));
  res.json({
    ok: true,
    groups,
    ungroupedCount: accounts.filter((a) => !a.groupIds || a.groupIds.length === 0).length,
    totalCount: accounts.length,
  });
});

app.post("/api/v1/groups", (req, res) => {
  try {
    const { name, color, ensure = true } = req.body || {};
    if (ensure) {
      const { group, created } = store.ensureGroup({ name, color });
      return res.json({ ok: true, group, created });
    }
    const group = store.createGroup({ name, color });
    res.json({ ok: true, group, created: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// 2. List Mailboxes (filter by project name, groupId, status)
app.get("/api/v1/mailboxes", (req, res) => {
  const { project, groupId, status, includePassword } = req.query;
  const incPass = includePassword === "1" || includePassword === "true";
  let list = store.getAccounts();
  let filterGroupId = null;

  if (project) {
    const p = String(project).trim();
    if (p === "__ungrouped__" || p === "未分组") {
      list = list.filter((a) => !a.groupIds || a.groupIds.length === 0);
    } else {
      const grp = store.findGroupByName(p) || store.findGroup(p);
      if (!grp) {
        return res.json({ ok: true, count: 0, group: null, mailboxes: [] });
      }
      filterGroupId = grp.id;
      list = list.filter((a) => Array.isArray(a.groupIds) && a.groupIds.includes(grp.id));
    }
  } else if (groupId) {
    const gid = String(groupId);
    if (gid === "__ungrouped__") {
      list = list.filter((a) => !a.groupIds || a.groupIds.length === 0);
    } else {
      filterGroupId = gid;
      list = list.filter((a) => Array.isArray(a.groupIds) && a.groupIds.includes(gid));
    }
  }

  if (status) {
    list = list.filter((a) => a.status === String(status));
  }

  res.json({
    ok: true,
    count: list.length,
    mailboxes: list
      .slice()
      .sort((a, b) => {
        const tb = Date.parse((filterGroupId && b.groupTimestamps?.[filterGroupId]) || b.groupedAt || b.importedAt || 0);
        const ta = Date.parse((filterGroupId && a.groupTimestamps?.[filterGroupId]) || a.groupedAt || a.importedAt || 0);
        return tb - ta;
      })
      .map((a) => serializeV1Mailbox(a, incPass)),
  });
});

// 3. Allocate Mailbox(es) to a Project Category (supports reusing mailboxes across multiple projects!)
app.post("/api/v1/mailboxes/allocate", async (req, res) => {
  try {
    const {
      project,
      color,
      fromGroup = "__ungrouped__",
      email,
      note,
      mode = "add",
      verify = false,
      count = 1,
      includePassword = true,
    } = req.body || {};

    if (!project || !String(project).trim()) {
      return res.status(400).json({ ok: false, error: "缺少必填参数 project（项目分类名称）" });
    }

    const { group, created: groupCreated } = store.ensureGroup({
      name: String(project).trim(),
      color,
    });
    const assignMode = mode === "replace" ? "replace" : "add";

    // Mode A: Add/move a specific mailbox into the project group
    if (email) {
      const acc = store.findAccount(String(email).trim());
      if (!acc) {
        return res.status(404).json({ ok: false, error: `未找到邮箱: ${email}` });
      }
      if (verify) {
        const vr = await oauth.refreshStoredAccount(acc, "api_allocate");
        if (!vr.ok) {
          return res.status(502).json({ ok: false, error: `邮箱令牌校验失败: ${vr.error}` });
        }
      }
      const updated = store.updateAccountMeta(acc.id, {
        groupId: group.id,
        mode: assignMode,
        ...(note !== undefined ? { note } : {}),
      });
      const serialized = serializeV1Mailbox(updated, Boolean(includePassword));
      return res.json({
        ok: true,
        group,
        groupCreated,
        count: 1,
        mailbox: serialized,
        mailboxes: [serialized],
      });
    }

    // Mode B: Pick N available mailbox(es) from source pool (never re-picks one already in target project)
    const needCount = Math.max(1, Math.min(50, Number(count) || 1));
    let pool = store
      .getAccounts()
      .filter((a) => a.status !== "error" && !(Array.isArray(a.groupIds) && a.groupIds.includes(group.id)));

    if (fromGroup === "__ungrouped__" || fromGroup === "未分组") {
      pool = pool.filter((a) => !a.groupIds || a.groupIds.length === 0);
    } else if (fromGroup && fromGroup !== "all") {
      const srcGrp = store.findGroupByName(fromGroup) || store.findGroup(fromGroup);
      if (!srcGrp) {
        return res.status(404).json({ ok: false, error: `来源分组不存在: ${fromGroup}` });
      }
      pool = pool.filter((a) => Array.isArray(a.groupIds) && a.groupIds.includes(srcGrp.id));
    }

    if (pool.length === 0) {
      return res.status(404).json({
        ok: false,
        error: `来源池 (${fromGroup}) 中没有可用邮箱可分配给项目「${group.name}」`,
      });
    }

    const allocated = [];
    for (const candidate of pool) {
      if (allocated.length >= needCount) break;
      if (verify) {
        const vr = await oauth.refreshStoredAccount(candidate, "api_allocate");
        if (!vr.ok) continue;
      }
      const updated = store.updateAccountMeta(candidate.id, {
        groupId: group.id,
        mode: assignMode,
        ...(note !== undefined ? { note } : {}),
      });
      allocated.push(serializeV1Mailbox(updated, Boolean(includePassword)));
    }

    if (allocated.length === 0) {
      return res.status(502).json({ ok: false, error: "候选邮箱令牌校验均失败，无可用邮箱" });
    }

    res.json({
      ok: true,
      group,
      groupCreated,
      count: allocated.length,
      mailbox: allocated[0],
      mailboxes: allocated,
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// 3.5 Move / Add / Remove Mailbox Group(s) & Note
function handleMoveMailbox(req, res) {
  try {
    const body = req.body || {};
    const paramTarget = req.params.idOrEmail ? decodeURIComponent(req.params.idOrEmail) : null;
    const targets = [];

    if (paramTarget) targets.push(paramTarget);
    if (body.email) targets.push(body.email);
    if (body.id) targets.push(body.id);
    if (Array.isArray(body.emails)) targets.push(...body.emails);
    if (Array.isArray(body.ids)) targets.push(...body.ids);

    const uniqueTargets = [...new Set(targets.map((t) => String(t || "").trim()).filter(Boolean))];
    if (uniqueTargets.length === 0) {
      return res.status(400).json({ ok: false, error: "缺少目标邮箱或账号 ID（email / id）" });
    }

    const mode = body.mode === "replace" || body.mode === "remove" ? body.mode : "add";
    const rawProjects = Array.isArray(body.projects) ? body.projects : null;
    const rawGroupIds = Array.isArray(body.groupIds) ? body.groupIds : null;
    const rawProject = body.project ?? body.groupName ?? body.group ?? body.targetGroup;
    const rawGroupId = body.groupId;

    let resolvedGroupIds = undefined;
    let targetGroupId = undefined;
    let group = null;
    let groupCreated = false;

    if (rawProjects) {
      resolvedGroupIds = [];
      for (const item of rawProjects) {
        const p = String(item || "").trim();
        if (!p || p === "__ungrouped__" || p === "未分组") continue;
        const byId = store.findGroup(p);
        if (byId) {
          resolvedGroupIds.push(byId.id);
          group = byId;
        } else {
          const ensured = store.ensureGroup({ name: p, color: body.color });
          resolvedGroupIds.push(ensured.group.id);
          group = ensured.group;
          if (ensured.created) groupCreated = true;
        }
      }
    } else if (rawGroupIds) {
      resolvedGroupIds = rawGroupIds
        .map((gid) => store.findGroup(gid) || store.findGroupByName(gid))
        .filter(Boolean)
        .map((g) => g.id);
    } else if (rawProject !== undefined) {
      const p = rawProject === null ? "" : String(rawProject).trim();
      if (!p || p === "__ungrouped__" || p === "未分组") {
        targetGroupId = null;
      } else {
        const byId = store.findGroup(p);
        if (byId) {
          group = byId;
          targetGroupId = byId.id;
        } else {
          const ensured = store.ensureGroup({ name: p, color: body.color });
          group = ensured.group;
          groupCreated = ensured.created;
          targetGroupId = group.id;
        }
      }
    } else if (rawGroupId !== undefined) {
      const gid = rawGroupId === null ? "" : String(rawGroupId).trim();
      if (!gid || gid === "__ungrouped__") {
        targetGroupId = null;
      } else {
        const found = store.findGroup(gid) || store.findGroupByName(gid);
        if (!found) {
          return res.status(404).json({ ok: false, error: `分组不存在: ${gid}` });
        }
        group = found;
        targetGroupId = found.id;
      }
    }

    const updatedList = [];
    const notFound = [];

    for (const t of uniqueTargets) {
      const acc = store.findAccount(t);
      if (!acc) {
        notFound.push(t);
        continue;
      }
      const metaPatch = {
        ...(body.note !== undefined ? { note: body.note } : {}),
      };
      if (resolvedGroupIds !== undefined) {
        if (mode === "add") metaPatch.addGroupIds = resolvedGroupIds;
        else if (mode === "remove") metaPatch.removeGroupIds = resolvedGroupIds;
        else metaPatch.groupIds = resolvedGroupIds;
      } else if (targetGroupId !== undefined) {
        metaPatch.groupId = targetGroupId;
        metaPatch.mode = mode;
      }
      const updated = store.updateAccountMeta(acc.id, metaPatch);
      updatedList.push(serializeV1Mailbox(updated, Boolean(body.includePassword)));
    }

    if (updatedList.length === 0) {
      return res.status(404).json({ ok: false, error: `未找到目标邮箱: ${notFound.join(", ")}` });
    }

    res.json({
      ok: true,
      group,
      groupCreated,
      mode,
      count: updatedList.length,
      notFound,
      mailbox: updatedList[0],
      mailboxes: updatedList,
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
}

app.post("/api/v1/mailboxes/move", handleMoveMailbox);
app.patch("/api/v1/mailboxes/:idOrEmail", handleMoveMailbox);
app.put("/api/v1/mailboxes/:idOrEmail/group", handleMoveMailbox);
app.post("/api/v1/mailboxes/:idOrEmail/move", handleMoveMailbox);

// 4. Import Mailboxes directly into a Project Category
app.post("/api/v1/mailboxes/import", async (req, res) => {
  try {
    const { project, color, text, accounts: accList, note = "", verify = false } = req.body || {};
    let group = null;
    let groupCreated = false;
    if (project && String(project).trim()) {
      const ensured = store.ensureGroup({ name: String(project).trim(), color });
      group = ensured.group;
      groupCreated = ensured.created;
    }

    let rawText = String(text || "");
    if (!rawText && Array.isArray(accList)) {
      rawText = accList
        .map((item) =>
          typeof item === "string"
            ? item
            : `${item.email || ""}----${item.password || ""}----${item.clientId || item.client_id || ""}----${item.refreshToken || item.refresh_token || ""}`
        )
        .join("\n");
    }

    const { parsed, errors } = store.parseAccountLines(rawText);
    if (parsed.length === 0) {
      return res.status(400).json({ ok: false, error: "没有解析到有效账号", parseErrors: errors });
    }

    const { added, updated, affected } = store.upsertAccounts(parsed, {
      groupId: group ? group.id : null,
      note,
    });

    if (verify) {
      for (const acc of affected) {
        await oauth.refreshStoredAccount(acc, "api_import");
      }
    }

    res.json({
      ok: true,
      group,
      groupCreated,
      added,
      updated,
      parseErrors: errors,
      mailboxes: affected.map((a) => serializeV1Mailbox(store.findAccount(a.id), false)),
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Helper: optionally ensure mailbox is categorized under ?project=...
function maybeAssignProject(acc, projectName) {
  const clean = String(projectName || "").trim();
  if (!clean || !acc) return;
  const { group } = store.ensureGroup({ name: clean });
  if (!Array.isArray(acc.groupIds) || !acc.groupIds.includes(group.id)) {
    store.updateAccountMeta(acc.id, { groupId: group.id, mode: "add" });
  }
}

// 5. Fetch Mail List
app.get("/api/v1/mail/list", async (req, res) => {
  const { email, folder = "inbox", limit = 20, from, subject, since, onlyCode, project } = req.query;
  const acc = store.findAccount(email);
  if (!acc) {
    return res.status(404).json({ ok: false, error: "未找到该邮箱账号" });
  }
  maybeAssignProject(acc, project);

  const maxLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  const fetchRes = await mail.fetchForStoredAccount(acc, {
    folder: String(folder),
    limit: maxLimit,
  });
  if (!fetchRes.ok) {
    return res.status(502).json({ ok: false, error: fetchRes.error });
  }

  const messages = filterFetchedMessages(fetchRes.messages, { from, subject, since, onlyCode });
  res.json({
    ok: true,
    email: acc.email,
    folder,
    protocol: fetchRes.protocol,
    count: messages.length,
    messages,
  });
});

// 6. Fetch Latest Matching Mail (with extracted OTP code & actionLink)
app.get("/api/v1/mail/latest", async (req, res) => {
  const { email, folder = "inbox", from, subject, since, onlyCode, project } = req.query;
  const acc = store.findAccount(email);
  if (!acc) {
    return res.status(404).json({ ok: false, error: "未找到该邮箱账号" });
  }
  maybeAssignProject(acc, project);

  const fetchRes = await mail.fetchForStoredAccount(acc, {
    folder: String(folder),
    limit: 15,
  });
  if (!fetchRes.ok) {
    return res.status(502).json({ ok: false, error: fetchRes.error });
  }

  const matched = filterFetchedMessages(fetchRes.messages, { from, subject, since, onlyCode });
  const latest = matched[0] || null;
  res.json({
    ok: true,
    email: acc.email,
    folder,
    protocol: fetchRes.protocol,
    matched: Boolean(latest),
    code: latest ? latest.code : null,
    actionLink: latest ? latest.actionLink : null,
    message: latest,
  });
});

// 7. Wait / Long-Poll for Incoming Verification Mail
app.get("/api/v1/mail/wait", async (req, res) => {
  const {
    email,
    folder = "inbox",
    from,
    subject,
    since,
    onlyCode,
    project,
    timeout = 30,
    interval = 3,
  } = req.query;

  const acc = store.findAccount(email);
  if (!acc) {
    return res.status(404).json({ ok: false, error: "未找到该邮箱账号" });
  }
  maybeAssignProject(acc, project);

  const timeoutMs = Math.max(3, Math.min(120, Number(timeout) || 30)) * 1000;
  const intervalMs = Math.max(2, Math.min(15, Number(interval) || 3)) * 1000;
  const startedAt = Date.now();
  let aborted = false;
  req.on("close", () => { aborted = true; });

  while (!aborted) {
    const fetchRes = await mail.fetchForStoredAccount(acc, {
      folder: String(folder),
      limit: 10,
    });
    if (!fetchRes.ok) {
      return res.status(502).json({ ok: false, error: fetchRes.error });
    }

    const matched = filterFetchedMessages(fetchRes.messages, { from, subject, since, onlyCode });
    if (matched.length > 0) {
      const latest = matched[0];
      return res.json({
        ok: true,
        email: acc.email,
        folder,
        protocol: fetchRes.protocol,
        matched: true,
        timedOut: false,
        elapsedMs: Date.now() - startedAt,
        code: latest.code || null,
        actionLink: latest.actionLink || null,
        message: latest,
      });
    }

    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, remaining)));
  }

  if (aborted) return;
  res.json({
    ok: true,
    email: acc.email,
    folder,
    matched: false,
    timedOut: true,
    elapsedMs: Date.now() - startedAt,
    code: null,
    actionLink: null,
    message: null,
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`\n================================================`);
  console.log(`  Outlook Mail Hub 已启动`);
  console.log(`  Web 面板: http://localhost:${PORT}`);
  console.log(`  数据文件: ${store.DB_PATH}`);
  console.log(`  登录认证: ${auth.isInitialized() ? `已就绪 (管理员: ${store.getAuth().username})` : "首次访问页面时设置管理员账号密码"}`);
  console.log(`================================================\n`);
});
