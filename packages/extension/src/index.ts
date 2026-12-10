import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  agentMessage,
  agentTools,
  openBoundEngine,
  piDriver,
  readDelivery,
  sessionId,
  messageId,
} from '@dokana/engine';
import { loadRoleConfiguration, resolveProfileModel } from './role-config.js';

export { loadRoleConfiguration, resolveProfileModel } from './role-config.js';
export type { RoleCapabilities, RoleConfiguration, RoleProfile } from './role-config.js';

export default function dokana(pi: ExtensionAPI, openEngine = openBoundEngine): void {
  const agentDir = process.env['PI_DOKANA_AGENT_DIR'] ?? '';
  if (!agentDir || !isAbsolute(agentDir) || agentDir !== process.env['PI_CODING_AGENT_DIR']) {
    pi.registerCommand('dokana', {
      description: 'Dokana setup',
      handler: (_args, ctx) => {
        ctx.ui.notify(
          'Inactive: use a dedicated PI_CODING_AGENT_DIR = PI_DOKANA_AGENT_DIR with steeringMode: all.',
          'warning',
        );
        return Promise.resolve();
      },
    });
    return;
  }
  const assets = process.env['PI_DOKANA_ASSETS'];
  const config = process.env['PI_DOKANA_CONFIG'];
  if ((assets && !isAbsolute(assets)) || (config && !isAbsolute(config))) {
    throw new Error('Use absolute paths for trusted Dokana role configuration');
  }
  const roles = loadRoleConfiguration({
    ...(assets ? { assetsDir: pathToFileURL(assets) } : {}),
    ...(config ? { rootConfig: pathToFileURL(config) } : {}),
  });
  const state = process.env['PI_DOKANA_STATE_DIR'] ?? join(agentDir, 'dokana');
  if (!isAbsolute(state)) throw new Error('PI_DOKANA_STATE_DIR must be absolute');
  let engine: ReturnType<typeof openBoundEngine> | undefined;
  let approved = false,
    diagnostic = 'not bound';
  let binding: symbol | undefined;
  let run: symbol | undefined;
  const calls = new Map<string, symbol>();
  const allowed = () => {
    if (!engine || !approved)
      throw new Error(`No delegation grant: ${diagnostic}. A human may run /dokana allow.`);
    return engine.controls;
  };
  const tools = agentTools(
    {
      spawn: (profile, message) => allowed().spawn(profile, message),
      send: (target, text) => allowed().send(target, text),
      stop: (target) => allowed().stop(target),
    },
    roles.root.capabilities,
    undefined,
    (id) => {
      if (!binding || calls.get(id) !== binding) throw new Error('Expired tool call');
      calls.delete(id);
    },
  );
  const names = [...roles.root.tools, ...tools.map((t) => t.name)];
  for (const tool of tools) pi.registerTool(tool);
  const publish = (type: string, data: unknown) => {
    pi.events.emit('dokana:event', Object.freeze({ type, data, pid: process.pid }));
  };

  async function close() {
    approved = false;
    binding = undefined;
    run = undefined;
    calls.clear();
    await engine?.close();
    engine = undefined;
  }
  async function bind(ctx: ExtensionContext, tree: boolean) {
    await close();
    try {
      const workspace = realpathSync(ctx.cwd);
      const sm = ctx.sessionManager;
      const file = sm.getSessionFile();
      if (!file) throw new Error('Persistent Pi session required');
      function requireAll() {
        const settings = SettingsManager.create(workspace, agentDir, {
          projectTrusted: ctx.isProjectTrusted(),
        });
        if (
          settings.getGlobalSettings().steeringMode !== 'all' ||
          settings.getSteeringMode() !== 'all'
        ) {
          throw new Error('Set steeringMode: all in the dedicated settings.json and restart Pi');
        }
      }
      requireAll();
      mkdirSync(state, { recursive: true, mode: 0o700 });
      const root = sessionId(sm.getSessionId());
      // Setting an explicit model can append a model_change entry before the writer lock.
      // Remember the navigation target now, but only append the anchor under that lock.
      const needsAnchor = tree && sm.getEntries().some((e) => e.parentId === sm.getLeafId());
      const activeBranch = () => {
        const anchorType = 'dokana.branch';
        if (needsAnchor) pi.appendEntry(anchorType, root);
        return (
          sm
            .getBranch()
            .findLast((e) => e.type === 'custom' && e.customType === anchorType && e.data === root)
            ?.id ?? null
        );
      };
      const token = Symbol(root);
      binding = token;
      if (
        roles.root.model &&
        !(await pi.setModel(
          resolveProfileModel(roles.root, ctx.model, (p, id) => ctx.modelRegistry.find(p, id)),
        ))
      )
        throw new Error('Root model unavailable');
      if (roles.root.thinking) pi.setThinkingLevel(roles.root.thinking);
      const current = () => {
        if (binding !== token || sm.getSessionId() !== root || sm.getSessionFile() !== file)
          throw new Error('Expired host binding');
        return { workspace, file, pi: root, leaf: sm.getLeafId(), idle: ctx.isIdle() };
      };
      const instance = openEngine(state, {
        branch: activeBranch,
        identity: { workspace, root, file },
        current,
        open: piDriver({
          cwd: workspace,
          agentDir,
          sessionDir: join(state, 'history'),
          configure(a) {
            const role = roles.getProfile(a.profile ?? '');
            return {
              prompt: role.prompt,
              model: resolveProfileModel(role, ctx.model, (p, id) => ctx.modelRegistry.find(p, id)),
              ...(role.thinking ? { thinkingLevel: role.thinking } : {}),
              builtinTools: role.tools,
              policy: role.capabilities,
            };
          },
          onEvent: (actor, type, name, callId) => {
            if (binding === token) publish(type, Object.freeze({ sessionId: actor, name, callId }));
          },
        }),
        receive(m) {
          current();
          requireAll();
          pi.sendMessage(agentMessage(m), { triggerTurn: true, deliverAs: 'steer' });
        },
        onError(error) {
          if (binding === token)
            ctx.ui.notify(error instanceof Error ? error.message : 'Dokana failed', 'error');
        },
      });
      engine = instance;
      const awaitingReview = new Set<string>();
      instance.subscribe((event) => {
        if (binding !== token) return;
        publish(event.type, event);
        if (binding !== token || !ctx.hasUI || event.type !== 'message') return;
        if (event.state !== 'needs_review') {
          awaitingReview.delete(event.messageId);
        } else if (!awaitingReview.has(event.messageId)) {
          awaitingReview.add(event.messageId);
          ctx.ui.notify(
            `Dokana: message ${event.messageId} for recipient ${event.sessionId} needs review. Pending delivery to this recipient is paused. Run /dokana inspect.`,
            'warning',
          );
        }
      });
      let reviewWarning: string | undefined;
      if (ctx.hasUI) {
        // Seed before queued recovery events run so the summary is not repeated per message.
        try {
          for (const message of instance.snapshot().messages) {
            if (message.state === 'needs_review') awaitingReview.add(message.id);
          }
          if (awaitingReview.size)
            reviewWarning = `Dokana: ${String(awaitingReview.size)} message(s) need review. Pending delivery to affected recipients is paused. Run /dokana inspect.`;
        } catch {
          reviewWarning =
            'Dokana: could not check for existing messages needing review. Run /dokana inspect.';
        }
      }
      diagnostic = 'bound';
      pi.setActiveTools(names);
      ctx.ui.notify(`Dokana ready: ${roles.root.name}. /dokana allow enables delegation.`, 'info');
      if (reviewWarning) ctx.ui.notify(reviewWarning, 'warning');
      publish('bound', { root, branch: instance.branch, profile: roles.root.name });
    } catch (error) {
      await close();
      diagnostic = error instanceof Error ? error.message : 'Dokana unavailable';
      pi.setActiveTools([]);
      ctx.ui.notify(diagnostic, 'error');
    }
  }
  pi.on('session_start', (_e, ctx) => bind(ctx, false));
  pi.on('session_tree', (_e, ctx) => bind(ctx, true));
  pi.on('session_shutdown', close);
  pi.on('before_agent_start', () => ({ systemPrompt: roles.root.prompt }));
  pi.on('agent_start', () => {
    run = binding;
  });
  pi.on('tool_call', (e) => {
    if (!binding || run !== binding || !names.includes(e.toolName) || !approved)
      return { block: true, reason: 'Tool not authorized in this binding' };
    calls.set(e.toolCallId, binding);
    return undefined;
  });
  pi.on('tool_execution_start', (e, ctx) => {
    publish(
      e.type,
      Object.freeze({
        sessionId: sessionId(ctx.sessionManager.getSessionId()),
        name: e.toolName,
        callId: e.toolCallId,
      }),
    );
  });
  pi.on('tool_execution_end', (e, ctx) => {
    calls.delete(e.toolCallId);
    publish(
      e.type,
      Object.freeze({
        sessionId: sessionId(ctx.sessionManager.getSessionId()),
        name: e.toolName,
        callId: e.toolCallId,
      }),
    );
  });
  pi.on('message_start', (e) => {
    if (binding && run === binding && e.message.role === 'custom') {
      const m = readDelivery(e.message);
      if (m) engine?.rootObserved(m);
    }
  });
  pi.on('agent_settled', () => {
    if (binding && run === binding) engine?.rootSettled();
    run = undefined;
  });
  pi.registerCommand('dokana', {
    description: 'allow | inspect | retry ID reason | abandon ID reason',
    handler: (args, ctx) => {
      const [cmd, id, ...reason] = args.trim().split(/\s+/u);
      if (!engine) ctx.ui.notify(diagnostic, 'warning');
      else if (cmd === 'allow') {
        approved = true;
        ctx.ui.notify('Delegation enabled for this binding', 'info');
      } else if ((cmd === 'retry' || cmd === 'abandon') && id) {
        engine.decide(messageId(id), cmd, reason.join(' '));
        ctx.ui.notify(`Decision recorded: ${id}`, 'info');
      } else ctx.ui.notify(JSON.stringify(engine.snapshot()), 'info');
      return Promise.resolve();
    },
  });
}
