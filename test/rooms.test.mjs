import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server.mjs';
import { createLLM } from '../server/llm.mjs';
import { inspectWorkspaceGit } from '../server/rooms.mjs';

async function startTestServer(extra = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetingroom-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'target-repo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const { server } = createApp({ mock: true, dataDir, ...extra });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const req = async (urlPath, opts = {}) => {
    const res = await fetch(`${base}${urlPath}`, {
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  };
  return {
    base,
    req,
    tmpDir,
    workspaceDir,
    async close() {
      await new Promise(r => server.close(r));
      await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
    },
  };
}

test('full lifecycle: create room, chat with both AIs, mark consensus, synthesize spec, save to workspace', async () => {
  const seenCwds = [];
  const srv = await startTestServer({
    llmFactory: participant => ({
      async chat({ system, cwd }) {
        seenCwds.push(cwd);
        if (system.includes('MODE:synthesize-spec')) {
          return { content: [{ type: 'text', text: '# Spec\n\n## 目标仓库\n- target-repo\n\n## 验收标准\n- npm test' }], model: 'test-model' };
        }
        return { content: [{ type: 'text', text: `[${participant.roleName}] 评审意见` }], model: 'test-model' };
      },
    }),
  });

  try {
    // 1. Create room bound to workspace
    const created = await srv.req('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: '色板一致性优化', workspace: srv.workspaceDir }),
    });
    assert.equal(created.status, 200);
    const roomId = created.body.room.id;
    assert.equal(created.body.room.workspace, srv.workspaceDir);
    assert.equal(created.body.room.status, 'discussing');

    // 2. Send message to both primary & peer
    const chat = await srv.req(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '动作表怎么继承色板？', target: 'both' }),
    });
    assert.equal(chat.status, 200);
    assert.equal(chat.body.room.messages.length, 3);
    assert.deepEqual(seenCwds, [srv.workspaceDir, srv.workspaceDir]);

    // 3. Mark primary & peer replies as consensus
    const aiMsgs = chat.body.room.messages.filter(m => m.role !== 'user');
    for (const m of aiMsgs) {
      const dec = await srv.req(`/api/rooms/${roomId}/messages/${m.id}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision: true }),
      });
      assert.equal(dec.status, 200);
    }

    // 4. Synthesize Spec
    const synth = await srv.req(`/api/rooms/${roomId}/spec/synthesize`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(synth.status, 200);
    assert.equal(synth.body.room.status, 'spec_ready');
    assert.match(synth.body.room.spec.markdown, /# Spec/);

    // 5. Save Spec to workspace docs/specs/
    const saved = await srv.req(`/api/rooms/${roomId}/spec/save`, {
      method: 'POST',
      body: JSON.stringify({ relativePath: 'docs/specs/palette-consensus.md' }),
    });
    assert.equal(saved.status, 200);
    const expectedPath = path.join(srv.workspaceDir, 'docs', 'specs', 'palette-consensus.md');
    assert.equal(saved.body.savedPath, expectedPath);
    assert.ok(fs.existsSync(expectedPath));
    assert.match(saved.body.handoffPrompt, /palette-consensus\.md/);

    // 6. Reject path traversal outside workspace
    const badSave = await srv.req(`/api/rooms/${roomId}/spec/save`, {
      method: 'POST',
      body: JSON.stringify({ relativePath: '../../escape.md' }),
    });
    assert.equal(badSave.status, 400);
  } finally {
    await srv.close();
  }
});

test('image upload and room status transition', async () => {
  const srv = await startTestServer();
  try {
    const created = await srv.req('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: '纯方案讨论' }),
    });
    const roomId = created.body.room.id;

    // 1x1 transparent PNG
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const up = await srv.req(`/api/rooms/${roomId}/uploads`, {
      method: 'POST',
      body: JSON.stringify({ name: 'shot.png', dataUrl: `data:image/png;base64,${pngBase64}` }),
    });
    assert.equal(up.status, 200);
    assert.ok(up.body.image.url.startsWith('/api/uploads/'));

    const imgRes = await fetch(`${srv.base}${up.body.image.url}`);
    assert.equal(imgRes.status, 200);

    // Status update
    const patch = await srv.req(`/api/rooms/${roomId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'verified' }),
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.room.status, 'verified');

    // Saving spec without workspace returns 400
    const noWs = await srv.req(`/api/rooms/${roomId}/spec/save`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(noWs.status, 400);
  } finally {
    await srv.close();
  }
});

test('SSE streaming messages and one-click continue debate round', async () => {
  const srv = await startTestServer();
  try {
    const created = await srv.req('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: '流式对撞测试' }),
    });
    const roomId = created.body.room.id;

    // 1. Stream initial discussion
    const res1 = await fetch(`${srv.base}/api/rooms/${roomId}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '测试流式分步上屏', target: 'both' }),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.text();
    assert.match(body1, /event: thinking/);
    assert.match(body1, /event: room/);
    assert.match(body1, /event: done/);

    // 2. Continue debate 1 round without typing
    const res2 = await fetch(`${srv.base}/api/rooms/${roomId}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ continueDebate: true, target: 'both' }),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.text();
    assert.match(body2, /继续对撞 1 轮/);
    assert.match(body2, /event: done/);

    const finalRoom = await srv.req(`/api/rooms/${roomId}`);
    assert.equal(finalRoom.body.room.messages.length, 6);
  } finally {
    await srv.close();
  }
});

function createFakeSpawn(run) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {} };
    child.killed = false;
    child.kill = () => { child.killed = true; };
    queueMicrotask(() => run(child));
    return child;
  };
}

test('CLI timeout keeps alive while streaming output and fails on idle or max timeout', async () => {
  // 1. Active output extends past idleTimeoutMs
  const activeLlm = createLLM(
    { chatProvider: 'kimicode', kimiBin: 'fake-kimi', cliIdleTimeoutMs: 120, cliMaxTimeoutMs: 600 },
    {
      spawnImpl: createFakeSpawn(child => {
        setTimeout(() => child.stdout.emit('data', '{"role":"meta","type":"system.version"}\n'), 60);
        setTimeout(() => child.stdout.emit('data', '{"role":"assistant","content":"完成审查"}\n'), 140);
        setTimeout(() => child.emit('close', 0), 170);
      }),
    },
  );
  const okRes = await activeLlm.chat({ system: 'sys', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(okRes.content[0].text, '完成审查');

  // 2. Idle timeout fires when silent
  let idleKilled = false;
  const idleLlm = createLLM(
    { chatProvider: 'kimicode', kimiBin: 'fake-kimi', cliIdleTimeoutMs: 80, cliMaxTimeoutMs: 500 },
    {
      spawnImpl: createFakeSpawn(child => {
        const origKill = child.kill;
        child.kill = () => { idleKilled = true; origKill(); };
      }),
    },
  );
  await assert.rejects(
    () => idleLlm.chat({ system: 'sys', messages: [{ role: 'user', content: 'hi' }] }),
    /无响应超时/,
  );
  assert.equal(idleKilled, true);

  // 3. Max timeout fires even if output keeps arriving
  let maxKilled = false;
  const maxLlm = createLLM(
    { chatProvider: 'kimicode', kimiBin: 'fake-kimi', cliIdleTimeoutMs: 100, cliMaxTimeoutMs: 180 },
    {
      spawnImpl: createFakeSpawn(child => {
        const timer = setInterval(() => child.stdout.emit('data', '{"role":"meta"}\n'), 50);
        const origKill = child.kill;
        child.kill = () => { clearInterval(timer); maxKilled = true; origKill(); };
      }),
    },
  );
  await assert.rejects(
    () => maxLlm.chat({ system: 'sys', messages: [{ role: 'user', content: 'hi' }] }),
    /总耗时超时/,
  );
  assert.equal(maxKilled, true);

  // 4. Oversized prompt spills to temp file + --add-dir to avoid Windows ENAMETOOLONG
  let seenArgs = [];
  let tempPathSeen = '';
  const longLlm = createLLM(
    { chatProvider: 'antigravity', agyBin: 'fake-agy', cliArgSafeLimit: 200 },
    {
      spawnImpl: (_bin, args) => {
        seenArgs = [...args];
        const pArg = args.find(a => a.startsWith('-p=')) || '';
        const m = pArg.match(/本地文件：([^\n]+)/);
        if (m) {
          tempPathSeen = m[1].trim();
          assert.ok(fs.existsSync(tempPathSeen), 'temp prompt file should exist while child runs');
          assert.ok(fs.readFileSync(tempPathSeen, 'utf8').includes('LONG_MARKER_XYZ'));
        }
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { end() {} };
        child.kill = () => {};
        queueMicrotask(() => {
          child.stdout.emit('data', '{"event":"result","result":{"status":"SUCCESS","response":"长上下文已读"}}\n');
          child.emit('close', 0);
        });
        return child;
      },
    },
  );
  const longRes = await longLlm.chat({ system: 'sys', messages: [{ role: 'user', content: 'LONG_MARKER_XYZ ' + 'A'.repeat(2000) }] });
  assert.equal(longRes.content[0].text, '长上下文已读');
  assert.ok(seenArgs.includes('--add-dir'));
  assert.ok(tempPathSeen && !fs.existsSync(tempPathSeen), 'temp prompt file should be cleaned up after exit');
});

test('room organization: rename, category, pin, archive ordering', async () => {
  const srv = await startTestServer();
  try {
    const r1 = (await srv.req('/api/rooms', { method: 'POST', body: JSON.stringify({ title: '议题 A' }) })).body.room;
    const r2 = (await srv.req('/api/rooms', { method: 'POST', body: JSON.stringify({ title: '议题 B' }) })).body.room;
    const r3 = (await srv.req('/api/rooms', { method: 'POST', body: JSON.stringify({ title: '议题 C' }) })).body.room;

    // Rename & set category on r1
    const p1 = await srv.req(`/api/rooms/${r1.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: '议题 A-重命名', category: '美术管线', pinned: true }),
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.room.title, '议题 A-重命名');
    assert.equal(p1.body.room.category, '美术管线');
    assert.equal(p1.body.room.pinned, true);

    // Archive r3
    const p3 = await srv.req(`/api/rooms/${r3.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(p3.status, 200);
    assert.equal(p3.body.room.archived, true);

    // List ordering: pinned first, then active, then archived
    const list = (await srv.req('/api/rooms')).body.rooms;
    assert.deepEqual(list.map(x => x.id), [r1.id, r2.id, r3.id]);
    assert.equal(list[0].category, '美术管线');
    assert.equal(list[0].pinned, true);
    assert.equal(list[2].archived, true);

    // Clear category & unarchive
    const clear1 = await srv.req(`/api/rooms/${r1.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ category: '' }),
    });
    assert.equal(clear1.body.room.category, '');
  } finally {
    await srv.close();
  }
});

test('dispatch consensus spec to AI executor in writable mode', async () => {
  const calls = [];
  const srv = await startTestServer({
    llmFactory: participant => ({
      async chat(params) {
        calls.push({ role: participant.roleName, writable: !!params.writable, cwd: params.cwd, system: params.system });
        if (params.system.includes('MODE:implement-spec')) {
          return { content: [{ type: 'text', text: '已完成修改并跑通测试' }], model: 'exec-model' };
        }
        return { content: [{ type: 'text', text: '共识意见：统一使用 ArtLock' }], model: 'chat-model' };
      },
    }),
  });

  try {
    const created = await srv.req('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: '派发实施闭环', workspace: srv.workspaceDir }),
    });
    const roomId = created.body.room.id;

    // 1. Generate a reply and mark it as consensus
    const chat = await srv.req(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '定方案', target: 'primary' }),
    });
    const aiMsg = chat.body.room.messages.find(m => m.role === 'primary');
    await srv.req(`/api/rooms/${roomId}/messages/${aiMsg.id}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: true }),
    });

    // 2. Dispatch directly (even without pre-synthesizing, should auto-save spec & execute with writable=true)
    const res = await fetch(`${srv.base}/api/rooms/${roomId}/spec/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executor: 'peer', extraNote: '只做 P0' }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /event: thinking/);
    assert.match(sse, /event: done/);
    assert.match(sse, /已完成修改并跑通测试/);

    const implCall = calls.find(c => c.system.includes('MODE:implement-spec'));
    assert.ok(implCall);
    assert.equal(implCall.writable, true);
    assert.equal(implCall.cwd, srv.workspaceDir);

    const updated = (await srv.req(`/api/rooms/${roomId}`)).body.room;
    assert.equal(updated.status, 'implementing');
    assert.ok(updated.spec.savedPath && fs.existsSync(updated.spec.savedPath));
    assert.ok(updated.messages.some(m => m.text.includes('已完成修改并跑通测试')));
  } finally {
    await srv.close();
  }
});


test('inspectWorkspaceGit recognizes repo without commits and rejects non-git dirs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-git-test-'));
  try {
    const repoDir = path.join(tmp, 'unborn-repo');
    const plainDir = path.join(tmp, 'plain-dir');
    fs.mkdirSync(repoDir);
    fs.mkdirSync(plainDir);

    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature-init'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# init\n');

    const git = await inspectWorkspaceGit(repoDir);
    assert.equal(git.configured, true);
    assert.equal(git.exists, true);
    assert.equal(git.isGit, true);
    assert.equal(git.branch, 'feature-init');
    assert.ok(git.dirtyCount >= 1);
    assert.equal(git.lastCommit, '');

    const plain = await inspectWorkspaceGit(plainDir);
    assert.equal(plain.exists, true);
    assert.equal(plain.isGit, false);

    // Commit on branch still works normally
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: repoDir });
    const committed = await inspectWorkspaceGit(repoDir);
    assert.equal(committed.isGit, true);
    assert.equal(committed.branch, 'feature-init');
    assert.equal(committed.dirtyCount, 0);
    assert.match(committed.lastCommit, /init/);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});

test('concurrent rooms run independently and report per-room busy state', async () => {
  let releaseA;
  const gateA = new Promise(resolve => { releaseA = resolve; });
  const srv = await startTestServer({
    llmFactory: () => ({
      async chat({ messages }) {
        const last = String(messages?.[messages.length - 1]?.content || '');
        if (last.includes('ROOM_A_SLOW')) {
          await gateA;
          return { content: [{ type: 'text', text: 'A 完成' }], model: 'm' };
        }
        return { content: [{ type: 'text', text: 'B 完成' }], model: 'm' };
      },
    }),
  });

  try {
    const rA = (await srv.req('/api/rooms', { method: 'POST', body: JSON.stringify({ title: '房间A' }) })).body.room.id;
    const rB = (await srv.req('/api/rooms', { method: 'POST', body: JSON.stringify({ title: '房间B' }) })).body.room.id;

    const streamA = fetch(`${srv.base}/api/rooms/${rA}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ROOM_A_SLOW', target: 'primary' }),
    }).then(r => r.text());

    await new Promise(r => setTimeout(r, 120));
    const roomAState = await srv.req(`/api/rooms/${rA}`);
    const roomBState = await srv.req(`/api/rooms/${rB}`);
    assert.equal(roomAState.body.busy, true);
    assert.equal(roomBState.body.busy, false);

    const resB = await srv.req(`/api/rooms/${rB}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '房间B独立发送', target: 'primary' }),
    });
    assert.equal(resB.status, 200);

    releaseA();
    const sseA = await streamA;
    assert.match(sseA, /A 完成/);
    const finalA = await srv.req(`/api/rooms/${rA}`);
    assert.equal(finalA.body.busy, false);
    assert.ok(finalA.body.room.messages.some(m => m.text === 'A 完成'));
    assert.ok(!finalA.body.room.messages.some(m => m.text === 'B 完成'));
  } finally {
    releaseA();
    await srv.close();
  }
});

test('on-demand judge brief supports latest, picked, and all scopes and synthesizes spec by default', async () => {
  const seen = [];
  const srv = await startTestServer({
    llmFactory: participant => ({
      async chat({ system, messages }) {
        seen.push({
          roleName: participant.roleName,
          isJudgeBrief: system.includes('MODE:meetingroom-judge-brief'),
          isSynth: system.includes('MODE:synthesize-spec'),
          msgTexts: (messages || []).map(m => String(m.content || '')),
        });
        if (system.includes('MODE:meetingroom-judge-brief')) {
          return { content: [{ type: 'text', text: '### 一句话结论\n推荐方案 A。\n### 需要你拍板的选择\n选 A 还是 B？' }], model: 'judge-fast' };
        }
        if (system.includes('MODE:synthesize-spec')) {
          return { content: [{ type: 'text', text: '# Spec by Judge' }], model: 'judge-fast' };
        }
        return { content: [{ type: 'text', text: `回复-${participant.roleName}` }], model: 'debater' };
      },
    }),
  });

  try {
    const created = await srv.req('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: '裁判总结测试' }),
    });
    const roomId = created.body.room.id;
    assert.ok(created.body.room.judge);
    assert.equal(created.body.room.judge.roleName, '中立裁判与总结者');

    await srv.req(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '讨论一个方案', target: 'both' }),
    });
    const afterDebate = (await srv.req(`/api/rooms/${roomId}`)).body.room;
    const primaryMsg = afterDebate.messages.find(m => m.role === 'primary');
    const peerMsg = afterDebate.messages.find(m => m.role === 'peer');

    // 1. Latest-only brief: only sees peerMsg (the latest AI reply)
    const resLatest = await fetch(`${srv.base}/api/rooms/${roomId}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ judgeBrief: true, briefScope: 'latest' }),
    });
    assert.equal(resLatest.status, 200);
    await resLatest.text();
    const latestCall = seen[seen.length - 1];
    assert.equal(latestCall.isJudgeBrief, true);
    assert.equal(latestCall.msgTexts.length, 1);
    assert.match(latestCall.msgTexts[0], /风险与漏洞审查官/);

    // 2. Picked brief: only sees specifically chosen primaryMsg
    const resPicked = await fetch(`${srv.base}/api/rooms/${roomId}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ judgeBrief: true, briefScope: 'picked', briefMessageIds: [primaryMsg.id] }),
    });
    assert.equal(resPicked.status, 200);
    await resPicked.text();
    const pickedCall = seen[seen.length - 1];
    assert.equal(pickedCall.msgTexts.length, 1);
    assert.match(pickedCall.msgTexts[0], /主方案架构师/);

    // 3. Full brief & mark as consensus -> synthesize defaults to judge
    const resAll = await fetch(`${srv.base}/api/rooms/${roomId}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ judgeBrief: true, briefScope: 'all' }),
    });
    assert.equal(resAll.status, 200);
    const sse = await resAll.text();
    assert.match(sse, /召唤裁判总结/);
    assert.match(sse, /一句话结论/);

    const room = (await srv.req(`/api/rooms/${roomId}`)).body.room;
    const judgeMsg = room.messages.find(m => m.role === 'judge');
    assert.ok(judgeMsg);
    assert.ok(peerMsg);

    const dec = await srv.req(`/api/rooms/${roomId}/messages/${judgeMsg.id}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: true }),
    });
    assert.equal(dec.status, 200);
    const synth = await srv.req(`/api/rooms/${roomId}/spec/synthesize`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(synth.status, 200);
    assert.ok(seen.some(s => s.isSynth && s.roleName === '中立裁判与总结者'));
  } finally {
    await srv.close();
  }
});

test('meeting skills injection and multi-task isolation within a room', async () => {
  const seenSystems = [];
  const srv = await startTestServer({
    llmFactory: () => ({
      async chat({ system }) {
        seenSystems.push(system);
        return { content: [{ type: 'text', text: '验收回复' }], model: 'm' };
      },
    }),
  });

  try {
    const meta = (await srv.req('/api/meta')).body;
    assert.ok(Array.isArray(meta.skills) && meta.skills.length >= 4);
    assert.ok(meta.skills.some(s => s.id === 'code-review'));

    const created = await srv.req('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: '多任务与Skill测试', workspace: srv.workspaceDir, skillId: 'code-review' }),
    });
    const roomId = created.body.room.id;
    assert.equal(created.body.room.skillId, 'code-review');

    // Skill prompt should be injected into debate system prompt
    await srv.req(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '请验收改动', target: 'peer' }),
    });
    assert.ok(seenSystems.some(s => s.includes('严格代码验收 Skill')));

    // Create Task #1 and mark done
    const t1Res = await srv.req(`/api/rooms/${roomId}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Task #1 · P0 架构', specMarkdown: '# Spec 1' }),
    });
    assert.equal(t1Res.status, 200);
    const t1Id = t1Res.body.room.activeTaskId;
    await srv.req(`/api/rooms/${roomId}/tasks/${t1Id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'done' }),
    });

    // Create Task #2 independently; switching back to Task #1 restores Spec 1
    const t2Res = await srv.req(`/api/rooms/${roomId}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Task #2 · 修复 4 项 P0', specMarkdown: '# Spec 2' }),
    });
    const t2Id = t2Res.body.room.activeTaskId;
    assert.equal(t2Res.body.room.spec.markdown, '# Spec 2');
    assert.equal(t2Res.body.room.tasks.length, 2);

    const switched = await srv.req(`/api/rooms/${roomId}`, {
      method: 'PATCH',
      body: JSON.stringify({ activeTaskId: t1Id }),
    });
    assert.equal(switched.body.room.spec.markdown, '# Spec 1');

    // Delete Task #2 cleanly
    const del = await srv.req(`/api/rooms/${roomId}/tasks/${t2Id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(del.body.room.tasks.length, 1);
  } finally {
    await srv.close();
  }
});

test('per-task consensus isolation, clear decisions, auto-synthesize, and specified message synthesize', async () => {
  const synthPrompts = [];
  const srv = await startTestServer({
    llmFactory: participant => ({
      async chat({ system, messages }) {
        if (system.includes('MODE:synthesize-spec')) {
          synthPrompts.push(String(messages?.[0]?.content || ''));
          return { content: [{ type: 'text', text: '# 自动提炼规格\n- OK' }], model: 'm' };
        }
        if (system.includes('MODE:meetingroom-judge-brief')) {
          return { content: [{ type: 'text', text: '裁判最终简报结论：采用方案 B' }], model: 'm' };
        }
        return { content: [{ type: 'text', text: `[${participant.roleName}] 讨论内容` }], model: 'm' };
      },
    }),
  });

  try {
    const created = await srv.req('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: '共识与自动提炼测试' }),
    });
    const roomId = created.body.room.id;

    // 1. Debate + Judge brief
    const chat = await srv.req(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '方案 A 还是方案 B？', target: 'both' }),
    });
    const primaryMsg = chat.body.room.messages.find(m => m.role === 'primary');

    await fetch(`${srv.base}/api/rooms/${roomId}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ judgeBrief: true, briefScope: 'all' }),
    }).then(r => r.text());

    const afterJudge = (await srv.req(`/api/rooms/${roomId}`)).body.room;
    const judgeMsg = afterJudge.messages.find(m => m.role === 'judge');
    assert.ok(judgeMsg);

    // 2. Synthesize without selecting any consensus (auto mode should pick judge brief)
    const autoSynth = await srv.req(`/api/rooms/${roomId}/spec/synthesize`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(autoSynth.status, 200);
    assert.equal(autoSynth.body.sourceMode, 'auto');
    assert.match(synthPrompts[0], /裁判最终简报结论：采用方案 B/);

    // 3. Mark primaryMsg as consensus on Task #1, then create Task #2 -> Task #2 starts with 0 selected
    await srv.req(`/api/rooms/${roomId}/messages/${primaryMsg.id}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: true }),
    });
    const t2 = await srv.req(`/api/rooms/${roomId}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Task #2 · 新增量' }),
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.body.room.messages.filter(m => m.decision).length, 0);

    // 4. Synthesize directly from specified judgeMsg
    const specSynth = await srv.req(`/api/rooms/${roomId}/spec/synthesize`, {
      method: 'POST',
      body: JSON.stringify({ messageIds: [judgeMsg.id] }),
    });
    assert.equal(specSynth.status, 200);
    assert.equal(specSynth.body.sourceMode, 'specified');
    assert.equal(specSynth.body.room.messages.filter(m => m.decision).length, 1);

    // 5. Clear decisions with one click
    const cleared = await srv.req(`/api/rooms/${roomId}/decisions/clear`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.room.messages.filter(m => m.decision).length, 0);
  } finally {
    await srv.close();
  }
});
