/**
 * The `commands` module — answers slash commands in channels.
 *
 * Declares this wallet a bot (protocol §3.11) so clients render its commands in
 * their `/`-autocomplete, then listens for invocations and replies.
 *
 * ## How an invocation arrives
 *
 * A slash command is an **ordinary chat message** whose content starts with
 * `/name`, with this bot's wallet in the envelope's `mentions[]`. There is no
 * command message type — deliberately, so the traffic is indistinguishable from
 * chat and a hostile relay cannot selectively drop it.
 *
 * The cost of that design lands here: because a node cannot identify command
 * traffic, it cannot rate-limit it either. Per-invoker limiting is this module's
 * job, and it is the right place — only this bot knows what a command costs it.
 */

import type { ZodTypeAny } from 'zod';
import {
  MSG_TYPE_NAME,
  MessageType,
  parseCommand,
  type ButtonRow,
  type Envelope,
  type Notification,
} from '@ogmara/sdk';
import { NODE_LIMITS, type Config } from '../../config.js';
import { schedule, type ScheduledJob } from '../../scheduler.js';
import type { BotContext, BotModule, ModuleHandle, ModuleJob, PreflightFailure } from '../types.js';
import { botSchema, type BotConfig } from './schema.js';
import { CommandRateLimiter, NodeBudget, capFor } from './rateLimit.js';
import { buildHandlers, type CommandHandler } from './handlers.js';
import { decodeChatPayload } from './payload.js';
import {
  MAX_INVITE_RETRY_ATTEMPTS,
  bestInvitePerChannel,
  classifyInviteFailure,
  extractChannelInvites,
  inviteKey,
  inviteUsable,
  isPrivateChannel,
  loadAutoJoinState,
  saveAutoJoinState,
  type ChannelInviteNotice,
  type InviteFailureKind,
} from './autojoin.js';

/** Outcome of handling one invite in a poll — see `handleInvite`. */
type InviteOutcome = 'done' | 'retry' | 'deferred';

/** What preflight needs to know about a channel before listening in it. */
export interface ChannelFacts {
  readonly name: string;
  /** True for a force-encrypted private channel. */
  readonly encrypted: boolean;
  /**
   * True for a Private channel (`channel_type` Private) — the type whose
   * join must carry a signed invite (l2-node 0.140.0+, spec 05 §8.4). Not the
   * same as `encrypted`: new Public/ReadPublic channels are encrypted too,
   * and need no invite.
   */
  readonly isPrivate: boolean;
  /** Whether this wallet is allowed to post here at all. */
  readonly canPost: boolean;
}

/** Services the module needs that the core or another module owns. */
export interface CommandsDeps {
  /**
   * Send a plain chat message. Routed through the shared posting path.
   * `buttons` attaches a row (protocol §3.3) — omit for an ordinary reply.
   * Returns the new message's `msg_id` — the caller (`send` in index.ts)
   * uses it to record which messages THIS bot posted with buttons, the
   * actual authorization gate for a later in-place edit of one (security
   * audit, BLOCKING — see `buttonMessageChannels`'s doc comment).
   */
  readonly reply: (
    channelId: number,
    text: string,
    mentions: string[],
    buttons?: ButtonRow[],
  ) => Promise<{ msgId: string }>;
  /**
   * Edit a message THIS bot's own wallet previously posted — the button
   * lifecycle mechanism (protocol §3.7): a bot swaps a card's text/button
   * row in place on a press rather than posting a new message every time.
   * Returns `false` on any failure (expired edit window, `msgId` not
   * actually this wallet's own message, a node/network error) rather than
   * throwing — the caller decides how to recover (see `sendEdit` below),
   * and "the edit didn't apply" is an ordinary, expected outcome here, not
   * an exceptional one. The one exception (0.42.0): it throws when the
   * channel is encrypted but no key may be used right now — a fresh reply
   * would be refused the same way, so it propagates like a failed `reply`.
   */
  readonly editReply: (
    channelId: number,
    msgId: string,
    text: string,
    buttons?: ButtonRow[],
  ) => Promise<boolean>;
  /** Subscribe to channel messages. Returns a close function. */
  readonly subscribeChannels: (
    channels: number[],
    onMessage: (envelope: Envelope) => void,
  ) => Promise<() => void>;
  /**
   * Describe a channel, for the preflight checks.
   *
   * Three outcomes, deliberately distinguished:
   *   - facts       — the channel is there and usable
   *   - `null`      — it does not exist, or is not visible to this wallet: a
   *                   config error, which will not fix itself
   *   - `'unreachable'` — the node could not answer. NOT a config error, and
   *                   reported as its own thing so the operator is not told to
   *                   fix channel ids because their node was restarting.
   */
  readonly describeChannel: (channelId: number) => Promise<ChannelFacts | null | 'unreachable'>;
  /** Publish the bot descriptor. */
  readonly publishDescriptor: (descriptor: {
    handle?: string;
    commands: Array<{ name: string; description: string; args_hint?: string }>;
  }) => Promise<void>;
  /**
   * Join a channel by id — a real signed write, subject to `posting.dryRun`.
   * `options.invite` is the raw signed `ChannelInvite` envelope a Private
   * channel join must carry (l2-node 0.140.0+); omitted for every other
   * channel type, and for a channel this wallet is already a member of (the
   * node accepts that join idempotently).
   */
  readonly joinChannel: (channelId: number, options?: { invite?: Uint8Array }) => Promise<void>;
  /**
   * Federate (replicate) a private channel from its host node, so this
   * wallet's own node — which may have never heard of it, since private
   * channels are host-node-scoped — learns its metadata/membership before a
   * join is attempted. Like `joinChannel`, the caller gates this on
   * `posting.dryRun`: it makes this wallet's node fetch from and cache data
   * about another node, which "nothing reaches the network in dry run"
   * should cover even though it isn't itself a signed publish.
   */
  readonly federateChannel: (
    channelId: number,
    hostUrl: string,
    options?: { invite?: Uint8Array },
  ) => Promise<void>;
  /**
   * Fetch this wallet's notifications, newest first, optionally since a
   * timestamp and/or filtered to one type. The type filter matters here: an
   * untyped page mixes every notification together, and a mention fires on
   * every command invocation — for a busy answering bot that can crowd
   * `channel_invite` out of the page long before this wallet ever sees it.
   */
  readonly getNotifications: (
    since?: number,
    limit?: number,
    type?: Notification['type'],
  ) => Promise<readonly Notification[]>;
  /**
   * Decrypt one encrypted channel message's ciphertext, resolving the
   * channel key (cache-first, else fetched and unwrapped from the node) as
   * needed. `'waiting'` means no key has been delivered to this wallet's
   * device yet — the only recovery is another member's client serving one
   * (spec §8.1.1); `'error'` means a key exists but decryption failed
   * (wrong/rotated epoch, or a corrupt frame).
   */
  readonly decryptChannelText: (
    channelId: number,
    encContent: Uint8Array,
    encNonce: Uint8Array,
    keyEpoch: number,
  ) => Promise<{ text: string } | 'waiting' | 'error'>;
  /**
   * Override the handler table. Tests only.
   *
   * Exists because every built-in handler costs 1, which makes the cost gates in
   * `preflight` unreachable from config alone — and an unreachable guard is an
   * untested guard. The gates are what caught a command that could never be
   * answered on the default tier, so they need a test that fails when they are
   * removed, not one that restates their arithmetic.
   */
  readonly handlersOverride?: (config: Config, bot: BotConfig) => Map<string, CommandHandler>;
}

/**
 * Make text safe to print to the operator's terminal.
 *
 * First line only, control characters and escapes removed — a reply can carry
 * text an attacker chose, and ANSI escapes in a terminal can rewrite or hide
 * what the operator is looking at.
 */
function forLog(text: string): string {
  const firstLine = text.split('\n')[0] ?? '';
  // eslint-disable-next-line no-control-regex
  return firstLine.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E]/gu, '');
}

/**
 * Why an invite cannot be used, for the operator's log. Never includes the
 * envelope itself — only whether one was present and its expiry, rendered
 * from a number (no attacker-chosen text reaches the terminal).
 */
function unusableInviteReason(invite: ChannelInviteNotice): string {
  if (invite.invite === undefined || invite.inviteExpiresAt === undefined) {
    return 'the notification carries no usable invite (node older than 0.140.0, or a malformed one)';
  }
  const at = new Date(invite.inviteExpiresAt);
  // An absurd far-future value would make toISOString() throw.
  const when = Number.isNaN(at.getTime()) ? String(invite.inviteExpiresAt) : at.toISOString();
  return `the invite has expired (valid until ${when}, less the 5-minute safety margin)`;
}

/**
 * Whether a frame is a new chat message.
 *
 * Accepts BOTH encodings on purpose: the envelope type declares `msg_type` as a
 * number, but the WebSocket serialises the Rust enum as its variant NAME, so a
 * numeric-only check silently rejects every live frame while passing every
 * hand-built test fixture.
 */
/**
 * The WebSocket's spelling of a chat message.
 *
 * Hoisted with a literal fallback because the indexed lookup is
 * `string | undefined`: were the SDK ever to drop the key, comparing against
 * `undefined` would make `isChatMessage(undefined)` true and let every
 * unlabelled frame through.
 */
const CHAT_MESSAGE_NAME: string = MSG_TYPE_NAME[MessageType.ChatMessage] ?? 'ChatMessage';

function isChatMessage(msgType: unknown): boolean {
  return msgType === MessageType.ChatMessage || msgType === CHAT_MESSAGE_NAME;
}

/**
 * Longest wallet address or message id this module will retain.
 *
 * A bech32 address is ~62 characters and a msg_id is a hex digest; both are
 * comfortably under this. The point is not to validate them — the node already
 * did — but to keep an untrusted string from being stored at all.
 */
const MAX_ID_CHARS = 128;

/**
 * Replies one wallet may take from a single burst window.
 *
 * One helper, used by the limiter, the startup log and the preflight check —
 * because three copies of this arithmetic is how the preflight came to validate
 * a different limit from the one that actually applies.
 */
function walletWindowCap(burstCap: number, cfg: BotConfig): number {
  return capFor(burstCap, cfg.rateLimit.perWalletShareOfBudget);
}

function botConfig(config: Config): BotConfig {
  return config.bot;
}

/**
 * An independent COPY of a `BotConfig`, decoupled from `ctx.config.bot`'s
 * ongoing in-place mutation — see `liveCfg`'s own doc comment for why this
 * matters. `applyConfigInPlace` (config.ts) reassigns array/leaf fields by
 * reference (so `{ ...cfg }` alone decouples `channels`/`commands`/`handle`)
 * but mutates a nested PLAIN OBJECT's own fields in place without ever
 * replacing the object itself — `rateLimit` is exactly that, so it needs
 * its own shallow copy too, or `liveCfg.rateLimit.*` would keep tracking
 * `ctx.config.bot.rateLimit.*` regardless of what this function returns.
 */
function snapshotCfg(cfg: BotConfig): BotConfig {
  return { ...cfg, rateLimit: { ...cfg.rateLimit } };
}

/**
 * The `bot.commands`/`rateLimit.*`/`channels` preconditions, shared between
 * startup `preflight()` and a live `reconfigure()` — the latter needs the
 * SAME checks so that switching to an invalid combination live (an
 * undeclared command, a rate limit below some command's cost, a channel
 * this wallet cannot post in) is REJECTED rather than silently breaking a
 * running bot. Unlike `preflight()`, which can only ever abort startup,
 * `reconfigure()`'s caller must keep the previous, still-valid state
 * running when this returns non-null — see its own comment.
 */
async function validateBotConfig(
  ctx: BotContext,
  cfg: BotConfig,
  handlers: ReadonlyMap<string, CommandHandler>,
  describeChannel: CommandsDeps['describeChannel'],
): Promise<PreflightFailure | null> {
  // Every declared command must have a handler, or the bot advertises
  // something it will silently ignore — which reads to a user as the bot
  // being broken, and is worse than not advertising it at all.
  const undeclared = cfg.commands.filter((c) => !handlers.has(c.name)).map((c) => c.name);
  if (undeclared.length > 0) {
    return {
      message:
        `\nbot.commands declares ${undeclared.map((n) => `"/${n}"`).join(', ')}, ` +
        'which this build has no handler for.\n' +
        `Known commands: ${[...handlers.keys()].map((n) => `/${n}`).join(', ')}.\n` +
        'Remove the unknown entries, or the bot would advertise commands it silently ignores.',
    };
  }

  // Explicit rather than "every channel this wallet has joined". There is no
  // membership query to resolve that against, and probing every channel is
  // unbounded network work at startup — but more to the point, "answer
  // everywhere I have ever joined" is a surprising default for something
  // that spends the wallet's posting quota.
  // A command costing more than a limit can never be invoked: every attempt
  // is refused, and the user is told they are going too fast when in fact
  // they can never go slowly enough.
  //
  // Checked against EVERY gate, not just the per-minute one. There are three,
  // and the tightest is derived rather than configured — on an unregistered
  // wallet (5 messages per 10 min) the per-wallet window cap floors at 1,
  // which is below the cost of a command shipped in config.example.yaml.
  // Validating only `perWalletPerMinute` let that through.
  // Same helper the running NodeBudget uses, so this check cannot validate a
  // limit different from the one enforced.
  const burstCap = capFor(ctx.publisher.burstLimit, cfg.rateLimit.maxShareOfNodeBudget);
  const windowCap = walletWindowCap(burstCap, cfg);
  const gates: Array<{ limit: number; name: string; hint: string }> = [
    {
      limit: cfg.rateLimit.perWalletPerMinute,
      name: 'bot.rateLimit.perWalletPerMinute',
      hint: 'Raise it to at least the command\'s cost.',
    },
    {
      // Silent denial, which is worse: nothing is logged and nothing is sent.
      limit: cfg.rateLimit.globalPerMinute,
      name: 'bot.rateLimit.globalPerMinute',
      hint: 'Raise it to at least the command\'s cost.',
    },
    {
      limit: windowCap,
      name:
        `the per-wallet window cap (${windowCap} per ${NODE_LIMITS.burstWindowMinutes}min, ` +
        "derived from this wallet's node quota)",
      hint:
        'Register the wallet on-chain for 6x the node quota, or raise ' +
        'bot.rateLimit.maxShareOfNodeBudget / perWalletShareOfBudget.',
    },
  ];
  for (const gate of gates) {
    const blocked = cfg.commands
      .map((c) => ({ name: c.name, cost: handlers.get(c.name)?.cost ?? 1 }))
      .filter((c) => c.cost > gate.limit);
    if (blocked.length === 0) continue;
    // The most expensive, not merely the first: it is the one that sets the
    // limit the operator has to clear.
    const worst = blocked.reduce((a, b) => (b.cost > a.cost ? b : a));
    return {
      message:
        `\n"/${worst.name}" costs ${worst.cost}, which is more than ${gate.name} ` +
        `allows (${gate.limit}).\nNo wallet could ever invoke it — every attempt would ` +
        `be refused.\n${gate.hint}`,
    };
  }

  if (cfg.channels.length === 0) {
    return {
      message:
        '\nbot.enabled is true but bot.channels is empty.\n' +
        'List the channel ids the bot should answer in, e.g.\n  bot:\n    channels: [1, 7]',
    };
  }

  for (const id of cfg.channels) {
    const facts = await describeChannel(id);
    if (facts === 'unreachable') {
      // A PreflightFailure, not a thrown error: preflight already has a
      // clean "print this and exit 2" path, whereas a throw lands in the
      // process-level catch-all and prints a stack trace at an operator
      // whose node is simply down.
      return {
        message:
          `\nCould not reach the node to check channel ${id}.\n` +
          'This is the node being unavailable rather than a config problem — ' +
          'the bot will retry when it restarts.',
      };
    }
    if (facts === null) {
      return {
        message:
          `\nbot.channels lists channel ${id}, which this node does not serve or this ` +
          'wallet cannot see.\nCheck the id, and that the bot has joined the channel.',
      };
    }
    if (!facts.canPost) {
      return {
        message:
          `\nbot.channels lists channel ${id} ("${forLog(facts.name)}"), where this wallet is not ` +
          'allowed to post.\nIt could read commands but never answer them.',
      };
    }
  }
  return null;
}

export function createCommandsModule(deps: CommandsDeps): BotModule {
  let limiter: CommandRateLimiter | undefined;
  let nodeBudget: NodeBudget | undefined;
  let handlers: Map<string, CommandHandler> = new Map();
  let close: (() => void) | undefined;
  /**
   * The config every ONGOING piece of this module — the message handler,
   * the auto-join poll, the rate limiter's window-cap getter — actually
   * reads, instead of `ctx.config.bot` directly.
   *
   * REGRESSION GUARD, found by security audit before ship. `ctx.config.bot`
   * is a single object `applyConfigInPlace` mutates IN PLACE on every save,
   * and `settingsDeps.ts`'s `commit()` performs that mutation — persisting
   * to disk too — BEFORE `reconfigure()` ever gets to call
   * `validateBotConfig()`. A naive `cfg = botConfig(ctx.config)` is an
   * ALIAS into that same mutating object, not a snapshot: even when
   * `reconfigure()` correctly rejects an invalid save and leaves `handlers`/
   * `limiter`/`close` untouched, anything still reading `cfg.channels`/
   * `.commands`/`.handle` through that alias would observe the REJECTED
   * value anyway, since the mutation already happened. `liveCfg` is
   * reassigned to an independent copy (`snapshotCfg`) ONLY at the moment
   * `start()`/`reconfigure()` actually commits to a config — on rejection,
   * it simply keeps pointing at the last config that was actually approved.
   */
  let liveCfg: BotConfig | undefined;
  /**
   * False before start and after stop.
   *
   * Closing the socket does not un-dispatch a message already handed to the
   * callback, and handling is async — so without this a module that has been
   * stopped can still send a reply, spending the wallet's quota after shutdown
   * has been reported. "A stopped bot that keeps posting" is the same failure
   * the registry guards against for crons.
   */
  let running = false;
  /**
   * Hoisted out of `start()` (was a local `const`) so `stop()` and
   * `reconfigure()` — both defined once, inside the `ModuleHandle` `start()`
   * returns on its ONE call — always act on whichever job currently exists,
   * not the one that existed when they were first defined. Not touched by
   * `reconfigure()` today (its schedule already reconfigures live via the
   * existing `ModuleJob.configPath` hook, and none of `reconfigure()`'s own
   * fields affect it) — hoisted anyway as the fix for a concrete bug a
   * naive "redo start()'s body in place" reconfigure would hit the moment
   * anything DOES touch it: a second `schedule(...)` call would produce a
   * second job that `stop()`/`index.ts`'s reschedule hook — both already
   * closed over the first — would never see, silently orphaning it.
   */
  let autoJoinJob: ScheduledJob | undefined;
  /**
   * Guards `reconfigure()` against overlapping calls — two `bot.*` saves
   * close together could otherwise both pass the `running` check and both
   * rebuild the rate limiter / resubscribe channels concurrently, racing
   * each other's `close()`/`subscribeChannels()` calls. Mirrors
   * `scheduler.ts`'s own overlap guard around a scheduled task; lives here
   * rather than in `settingsDeps.ts` because `commit()` has no visibility
   * into a still-in-flight async hook from a previous save.
   */
  let reconfiguring = false;
  /**
   * Channel ids granted answer rights via invite (on top of `cfg.channels`,
   * which the operator wrote down by hand and has no cap). Loaded from the
   * persisted auto-join state at `start()` and grown by `pollForInvites` as
   * new invites are approved, up to `bot.autoJoin.maxAutoAnsweredChannels`.
   * Checked alongside `cfg.channels` in `handleMessage`'s channel gate —
   * this is a live JS-side set, not a WebSocket re-subscription: the node
   * broadcasts every public-channel message to every connected client
   * regardless of what it subscribed to (see the gate itself), so growing
   * this set is sufficient on its own for the bot to start answering there.
   */
  let autoAnsweredChannels = new Set<number>();
  /**
   * Channel id → when it first showed encrypted-shaped traffic it has never
   * successfully decrypted, since granted or since it last DID decrypt
   * something. Drives the `maxUnservedEncryptedHours` slot-reap in
   * `pollForInvites` — see that check's comment and the schema doc comment
   * on why a channel's own metadata can't be trusted to signal this.
   */
  let encryptedSince = new Map<number, number>();
  /**
   * Invite notifications already settled (key `channelId:timestamp` → its
   * timestamp) that a held-back cursor may fetch again; pruned below the
   * cursor after every poll. In memory only: after a restart a re-fetched,
   * already-joined invite is simply joined again (idempotent).
   */
  const resolvedInvites = new Map<string, number>();
  /** Transient-failure attempts per invite notification (same key), pruned with it. */
  const inviteAttempts = new Map<string, number>();
  /**
   * Message ids already answered, newest last.
   *
   * The WebSocket can re-deliver — a reconnect replays, and the node fans the
   * same frame to every connection — and an edit of an existing message arrives
   * as another broadcast carrying the full replacement text. Without this, one
   * message can be answered repeatedly, each time spending a quota slot, and a
   * user can drive that on purpose by editing their own message in a loop.
   */
  const answered = new Set<string>();
  /** Bound on `answered`; oldest entries are evicted first (insertion order). */
  const MAX_ANSWERED = 2048;
  /**
   * msg_id → channel_id of every message THIS bot posted carrying a button
   * row, newest last (security audit, BLOCKING).
   *
   * `via_button`/`reply_to` are attacker-controlled — any wallet can set
   * them on any message it sends (protocol §3.3; not a security boundary).
   * The node's own authorship check on the resulting `ChatEdit` only
   * verifies "does the caller's wallet match the TARGET's author" — it does
   * NOT verify that the target actually carried a button row, and it does
   * NOT verify the target's channel matches the one the press arrived in
   * (`resolve_chat_channel_id`, l2-node router.rs, documents this against
   * itself). Without this map, dispatching an edit for ANY `viaButton` +
   * `replyTo` pair — regardless of command, regardless of whether this bot
   * ever posted a button-bearing card at that id — let any wallet rewrite
   * ANY recent message this bot posted (a plain `/about` reply, say) by
   * addressing an unrelated command with a crafted `reply_to`, including
   * one naming a message in a DIFFERENT channel: the edit would land there,
   * and in an encrypted channel would additionally re-encrypt it under the
   * WRONG channel's key/epoch, permanently corrupting it for every member.
   * A press is now only routed to `sendEdit` when `replyTo` is a KNOWN
   * entry here AND its recorded channel matches the incoming message's own
   * channel — see `handleMessage`.
   */
  const buttonMessageChannels = new Map<string, number>();
  /** Bound on `buttonMessageChannels`; oldest entries evicted first (insertion order). */
  const MAX_BUTTON_MESSAGES = 2048;
  /** When the reply budget last blocked, so the log says it once, not per message. */
  let budgetWarnedAt = 0;
  /**
   * Channel id → when this module last logged "still waiting for a channel
   * key"/"could not decrypt" there, so a busy encrypted channel with no key
   * yet gets one line per window rather than one per incoming message.
   */
  const keyWaitWarnedAt = new Map<number, number>();
  /** Bound on `keyWaitWarnedAt`; oldest entries are evicted first (insertion order). */
  const MAX_KEY_WAIT_WARNED = 2048;

  return {
    name: 'commands',

    schemas: { bot: botSchema as ZodTypeAny },

    // `handle`/`channels`/`commands`/`rateLimit.*` are live via
    // `reconfigure()` below, which re-derives handlers/limiter/descriptor/
    // subscription from `ctx.config.bot` fresh — see its own doc comment for
    // exactly what it does and does not touch. `bot.enabled` and every
    // `bot.autoJoin.*` field OTHER than `schedule` stay restart-required —
    // left explicit rather than relying on the settings page's
    // restart-by-default fallback, so it stays obvious which of these still
    // need one if a live-apply path is added for them later.
    uiSchema: {
      // Permanently restart-required, NOT a gap: `registry.ts` decides which
      // modules are in the `started` list once, at boot, via `isEnabled()`.
      // Flipping this live would mean starting a module mid-process that
      // never ran `preflight()`, or tearing one down outside the normal
      // shutdown path — real, separate work the module contract does not
      // support today.
      'bot.enabled': {
        label: 'field.bot.enabled.label',
        help: 'field.bot.enabled.help',
        restart: true,
      },
      'bot.handle': {
        label: 'field.bot.handle.label',
        help: 'field.bot.handle.help',
        restart: false,
      },
      'bot.channels': {
        label: 'field.bot.channels.label',
        help: 'field.bot.channels.help',
        restart: false,
      },
      'bot.commands': {
        label: 'field.bot.commands.label',
        help: 'field.bot.commands.help',
        restart: false,
      },
      'bot.rateLimit.perWalletPerMinute': {
        label: 'field.bot.rateLimit.perWalletPerMinute.label',
        restart: false,
      },
      'bot.rateLimit.globalPerMinute': {
        label: 'field.bot.rateLimit.globalPerMinute.label',
        restart: false,
      },
      'bot.rateLimit.noticeCooldownSeconds': {
        label: 'field.bot.rateLimit.noticeCooldownSeconds.label',
        restart: false,
      },
      'bot.rateLimit.maxShareOfNodeBudget': {
        label: 'field.bot.rateLimit.maxShareOfNodeBudget.label',
        help: 'field.bot.rateLimit.maxShareOfNodeBudget.help',
        restart: false,
      },
      'bot.rateLimit.perWalletShareOfBudget': {
        label: 'field.bot.rateLimit.perWalletShareOfBudget.label',
        help: 'field.bot.rateLimit.perWalletShareOfBudget.help',
        restart: false,
      },
      'bot.autoJoin.schedule': {
        label: 'field.bot.autoJoin.schedule.label',
        help: 'field.bot.autoJoin.schedule.help',
        // Live: index.ts reschedules the actual cron job (see
        // `ModuleJob.configPath`). Unlike the news module's per-source
        // schedules, this job always exists whenever `bot.enabled` is true —
        // there's no separate autoJoin sub-flag that could leave it unset.
        restart: false,
      },
      'bot.autoJoin.statePath': {
        label: 'field.bot.autoJoin.statePath.label',
        help: 'field.bot.autoJoin.statePath.help',
        restart: true,
      },
      'bot.autoJoin.answerInvitedChannels': {
        label: 'field.bot.autoJoin.answerInvitedChannels.label',
        help: 'field.bot.autoJoin.answerInvitedChannels.help',
        restart: true,
      },
      'bot.autoJoin.maxAutoAnsweredChannels': {
        label: 'field.bot.autoJoin.maxAutoAnsweredChannels.label',
        help: 'field.bot.autoJoin.maxAutoAnsweredChannels.help',
        restart: true,
      },
    },

    isEnabled: (config) => botConfig(config).enabled,

    async preflight(ctx: BotContext): Promise<PreflightFailure | null> {
      const cfg = botConfig(ctx.config);
      handlers = (deps.handlersOverride ?? buildHandlers)(ctx.config, cfg);
      return validateBotConfig(ctx, cfg, handlers, deps.describeChannel);
    },

    async start(ctx: BotContext): Promise<ModuleHandle> {
      const cfg = botConfig(ctx.config);
      // Committed immediately: `start()` only ever runs after `preflight()`
      // already validated this exact `cfg` (registry.ts's `startAll` always
      // follows a successful `preflightAll`), and nothing here awaits before
      // callbacks that read `liveCfg` could possibly fire.
      liveCfg = snapshotCfg(cfg);
      if (handlers.size === 0) handlers = (deps.handlersOverride ?? buildHandlers)(ctx.config, cfg);

      // Restore previously-earned answer grants BEFORE subscribing, so a
      // restart does not silently stop answering somewhere it already had a
      // slot until the next invite poll rediscovers it — but RE-VALIDATED
      // against the CURRENT config on every start, not trusted as-is.
      // `pollForInvites` only checks the cap/flag when granting a NEW
      // channel, so without this a stale restored set could ratchet in two
      // ways an operator would reasonably expect to work and silently
      // wouldn't: lowering `maxAutoAnsweredChannels` after 20 channels were
      // already granted would never shrink back to the new cap (grants
      // only ever check `>=` against NEW ids, never re-trim the restored
      // set), and — worse — flipping `answerInvitedChannels` to `false` as
      // an incident-response "turn this off" reflex would leave every
      // already-granted channel answering forever, since that flag was
      // never consulted here at all. Both are exactly the safety valve an
      // operator reaches for and needs to actually work. The persisted
      // file itself is left untouched either way — flipping the flag back
      // on resumes every previously-earned grant without needing fresh
      // invites, which is what "pause", not "wipe", should mean.
      const restoredState = loadAutoJoinState(cfg.autoJoin.statePath, ctx.warn);
      autoAnsweredChannels = cfg.autoJoin.answerInvitedChannels
        ? new Set(restoredState.answerChannelIds.slice(0, cfg.autoJoin.maxAutoAnsweredChannels))
        : new Set();
      // Only carried forward for channels still actually granted above — a
      // channel dropped from the set (cap lowered, flag off) has no slot
      // left to reap and starting it fresh if re-granted later is correct.
      encryptedSince = new Map(
        Object.entries(restoredState.encryptedSince)
          .map(([id, ts]): [number, number] => [Number(id), ts])
          .filter(([id]) => autoAnsweredChannels.has(id)),
      );

      // Join every configured channel, UNCONDITIONALLY on every start, the
      // same way the descriptor is republished below — no local "already a
      // member" check, relying on the join being idempotent server-side.
      // Preflight already refused any of these that are unpostable or not
      // visible to this wallet, so this is a direct attempt, not a recheck —
      // an encrypted entry is NOT refused (this build can decrypt/reply
      // once a member's client serves it a key) and reaches here like any
      // other. Best-effort per channel: one failure must not stop the
      // module from starting and answering in the channels that DID work.
      for (const channelId of cfg.channels) {
        if (ctx.config.posting.dryRun) {
          ctx.log(`  [dry run] would join channel ${channelId}`);
          continue;
        }
        try {
          await deps.joinChannel(channelId);
        } catch (err) {
          ctx.warn(`  warning: could not join channel ${channelId} (${forLog(String(err))})`);
        }
      }
      // Read through getters, not snapshotted: the node's ceiling moves 6x when a
      // wallet registers on-chain, which an operator can do from the control
      // panel while the bot is running.
      nodeBudget = new NodeBudget(
        () => ctx.publisher.burstLimit,
        () => ctx.publisher.dailyLimit,
        cfg.rateLimit.maxShareOfNodeBudget,
      );
      const budget = nodeBudget;
      limiter = new CommandRateLimiter({
        ...cfg.rateLimit,
        // Built from the budget that actually exists, so no single wallet can
        // take the whole window however politely it paces itself. Reads
        // `liveCfg`, not `cfg`: this getter is called on every rate check for
        // as long as `limiter` lives, which can outlast this specific
        // start()/reconfigure() call by a long way — see `liveCfg`'s comment.
        perWalletPerWindow: () => walletWindowCap(budget.burstCap, liveCfg ?? cfg),
      });


      // Republish the descriptor UNCONDITIONALLY on every start, and do not
      // track what was last published (protocol §3.11). That local state
      // desyncs from what a node actually holds — after a node wipe, on a fresh
      // node, or on a dropped gossip message — and the bot would then believe
      // its commands were advertised while every client saw nothing. The node
      // compares content and suppresses its broadcast when nothing changed, so
      // republishing costs nothing.
      const descriptor = {
        ...(cfg.handle !== undefined ? { handle: cfg.handle } : {}),
        commands: cfg.commands.map((c) => ({
          name: c.name,
          description: c.description,
          ...(c.argsHint !== undefined ? { args_hint: c.argsHint } : {}),
        })),
      };
      if (ctx.config.posting.dryRun) {
        // Publishing the descriptor is a real signed ProfileUpdate against the
        // live network. Dry run means nothing reaches the network, and that has
        // to include declaring yourself a bot to everyone — otherwise an
        // operator testing a config has already published their handle and
        // command list before deciding to go live.
        ctx.log(`  [dry run] would advertise ${descriptor.commands.length} command(s)`);
      } else {
        try {
          await deps.publishDescriptor(descriptor);
        } catch (err) {
          // NOT fatal. This is one PUT to the profile endpoint; a 429 or a 5xx
          // there would otherwise throw out of start(), out of startAll, and
          // take down the news pipeline, which had nothing to do with it. A bot
          // that answers commands without an advertised picker is far better
          // than a bot that does not run.
          ctx.warn(
            `  warning: could not publish the bot descriptor (${forLog(String(err))}). ` +
              'Commands still work for anyone who types them; clients will not ' +
              'offer them in the "/" picker until the next restart succeeds.',
          );
        }
      }
      ctx.log(
        `Commands: advertising ${cfg.commands.length} command(s)` +
          (cfg.handle !== undefined ? ` as @${cfg.handle}` : '') +
          (cfg.commands.length > 0
            ? ` — ${cfg.commands.map((c) => `/${c.name}`).join(', ')}`
            : ''),
      );

      const perWalletWindow = walletWindowCap(nodeBudget.burstCap, cfg);
      ctx.log(
        `Commands: reply budget ${nodeBudget.burstCap}/10min, ${nodeBudget.dailyCap}/day ` +
          `(${Math.round(cfg.rateLimit.maxShareOfNodeBudget * 100)}% of this wallet's node quota; ` +
          'the rest stays reserved for posting)',
      );
      // Stated explicitly because it is the number users actually run into, and
      // it is derived rather than configured — an operator reading only
      // `perWalletPerMinute: 10` would have no idea the real ceiling is this.
      ctx.log(
        `Commands: any one wallet may take ${perWalletWindow} of those per 10min ` +
          `(perWalletShareOfBudget ${cfg.rateLimit.perWalletShareOfBudget})` +
          (perWalletWindow < 3 && !ctx.publisher.registered
            ? ' — low, because this wallet is unregistered; registering raises the node quota 6x'
            : perWalletWindow < 3
              ? ' — low; raise maxShareOfNodeBudget or perWalletShareOfBudget for a chattier bot'
              : ''),
      );

      ctx.log(`Commands: listening in channel(s) ${cfg.channels.join(', ')}`);

      running = true;
      close = await deps.subscribeChannels([...cfg.channels], (envelope) => {
        // `liveCfg`, not `cfg`: this callback fires for as long as the
        // subscription lives, potentially long after this start()/
        // reconfigure() call returned — see `liveCfg`'s own comment.
        void handleMessage(ctx, liveCfg ?? cfg, envelope).catch((err) => {
          // Through `forLog`: the SDK embeds up to 200 characters of the node's
          // raw response body in the message, so this text is not ours.
          ctx.warn(`  warning: command handling failed (${forLog(String(err))})`);
        });
      });

      // Catch up once immediately (so a restart doesn't wait for the first
      // scheduled tick before noticing an invite that arrived while the bot
      // was down), then keep checking on a schedule. Awaited like the
      // descriptor publish above: non-fatal on failure, but start() should
      // not report "running" before this wallet's channel membership has
      // actually settled.
      try {
        await pollForInvites(ctx, cfg);
      } catch (err) {
        ctx.warn(`  warning: initial invite check failed (${forLog(String(err))})`);
      }
      // `liveCfg`, not `cfg`: this cron callback fires on every scheduled
      // tick for the module's whole lifetime — see `liveCfg`'s own comment.
      // `cfg.autoJoin.schedule` itself is fine to read once here: it stays
      // restart-required except for a SEPARATE, already-existing live
      // hook (`bot.autoJoin.schedule` → `job.reschedule()`), which acts on
      // the `ScheduledJob` directly rather than through this closure.
      autoJoinJob = schedule(cfg.autoJoin.schedule, () => pollForInvites(ctx, liveCfg ?? cfg));
      ctx.log(
        `Commands: checking for channel invites "${cfg.autoJoin.schedule}" — next ` +
          `${autoJoinJob.nextRun()?.toISOString() ?? 'never'}`,
      );
      const jobs: ModuleJob[] = [
        {
          name: 'commands-autojoin',
          cron: cfg.autoJoin.schedule,
          job: autoJoinJob,
          configPath: 'bot.autoJoin.schedule',
        },
      ];

      return {
        jobs,
        async stop(): Promise<void> {
          running = false;
          close?.();
          close = undefined;
          autoJoinJob?.stop();
        },
      };
    },

    /**
     * Live-apply `bot.handle`/`channels`/`commands`/`rateLimit.*`.
     *
     * Deliberately narrower than "redo start()'s body": it re-derives only
     * what those specific fields feed — handlers, the rate limiter/budget,
     * the descriptor, and the channel subscription (rejoining afresh so a
     * newly-added channel is actually joined, exactly like `start()`'s own
     * unconditional-join loop). It does NOT touch `autoJoin` state (job,
     * persisted grants, restored channel set) — none of that is covered by
     * this uiSchema flip, `bot.autoJoin.schedule` already reconfigures live
     * through its own existing `ModuleJob.configPath` hook, and re-running
     * that restoration logic a second time mid-process is not what a
     * `handle`/`channels`/`commands`/`rateLimit` change should ever trigger.
     *
     * Validated against the SAME preconditions `preflight()` enforces at
     * startup (`validateBotConfig`) before anything is touched — an invalid
     * combination (an undeclared command, a rate limit below some command's
     * cost, a channel this wallet cannot post in) is rejected, leaving the
     * previous, still-running configuration in place and warning the
     * operator, rather than applying it and silently breaking the bot's
     * channel listening. This is the same "check before commit, keep
     * last-known-good on failure" shape `rebuildAiProvider()` (index.ts)
     * already applies to `ai.*`.
     *
     * `bot.enabled` itself stays restart-required, permanently: the module
     * registry (`registry.ts`) decides which modules are even IN the
     * `started` list once, at boot, via `isEnabled()` — flipping this
     * module in or out of a running process would mean starting a module
     * that never ran `preflight()`, or tearing one down outside the normal
     * shutdown path. That is real, separate work the registry does not
     * support today, not a gap this phase's field-level reconfigure can
     * safely paper over.
     */
    async reconfigure(ctx: BotContext): Promise<void> {
      if (!running || reconfiguring) return;
      reconfiguring = true;
      try {
        const cfg = botConfig(ctx.config);
        const nextHandlers = (deps.handlersOverride ?? buildHandlers)(ctx.config, cfg);

        const failure = await validateBotConfig(ctx, cfg, nextHandlers, deps.describeChannel);
        if (failure !== null) {
          ctx.warn(
            `  warning: live bot.* change rejected — ${failure.message.trim().replace(/\n+/g, ' ')} ` +
              'Keeping the previous configuration running.',
          );
          return;
        }
        // `validateBotConfig` just awaited real network calls — long enough
        // for a shutdown racing this save to have already called stop(). No
        // point re-joining channels or republishing a descriptor for a
        // module that just reported itself stopped; the subscription tail
        // below re-checks this again for the same reason.
        if (!running) return;
        handlers = nextHandlers;
        // The actual commit: everything reading `liveCfg` (handleMessage,
        // pollForInvites, the window-cap getter below) observes the new
        // config from this line on, and — critically — a REJECTED call
        // above never reached here, so those readers keep observing
        // whatever the last successful commit set. See `liveCfg`'s comment.
        liveCfg = snapshotCfg(cfg);

        nodeBudget = new NodeBudget(
          () => ctx.publisher.burstLimit,
          () => ctx.publisher.dailyLimit,
          cfg.rateLimit.maxShareOfNodeBudget,
        );
        const budget = nodeBudget;
        limiter = new CommandRateLimiter({
          ...cfg.rateLimit,
          perWalletPerWindow: () => walletWindowCap(budget.burstCap, liveCfg ?? cfg),
        });

        for (const channelId of cfg.channels) {
          if (ctx.config.posting.dryRun) {
            ctx.log(`  [dry run] would join channel ${channelId}`);
            continue;
          }
          try {
            await deps.joinChannel(channelId);
          } catch (err) {
            ctx.warn(`  warning: could not join channel ${channelId} (${forLog(String(err))})`);
          }
        }

        const descriptor = {
          ...(cfg.handle !== undefined ? { handle: cfg.handle } : {}),
          commands: cfg.commands.map((c) => ({
            name: c.name,
            description: c.description,
            ...(c.argsHint !== undefined ? { args_hint: c.argsHint } : {}),
          })),
        };
        if (ctx.config.posting.dryRun) {
          ctx.log(`  [dry run] would advertise ${descriptor.commands.length} command(s)`);
        } else {
          try {
            await deps.publishDescriptor(descriptor);
          } catch (err) {
            ctx.warn(
              `  warning: could not publish the bot descriptor (${forLog(String(err))}). ` +
                'Commands still work for anyone who types them; clients will not ' +
                'offer them in the "/" picker until the next restart succeeds.',
            );
          }
        }

        // Re-checked here, not just at entry: everything above this line has
        // awaited real network calls (describeChannel/joinChannel/
        // publishDescriptor), long enough for a shutdown racing this save to
        // have already called stop() — which set `running = false`, closed
        // the subscription, and reported the module stopped. Without this,
        // a stale reconfigure resuming afterward would close (a no-op, the
        // reference is already gone) and then OPEN A NEW subscription,
        // resurrecting exactly the listening the shutdown just tore down —
        // the same "stopped bot keeps working" failure `running` exists to
        // prevent for message handling, now for the subscription itself.
        if (!running) return;

        close?.();
        try {
          close = await deps.subscribeChannels([...cfg.channels], (envelope) => {
            void handleMessage(ctx, liveCfg ?? cfg, envelope).catch((err) => {
              ctx.warn(`  warning: command handling failed (${forLog(String(err))})`);
            });
          });
        } catch (err) {
          // Unguarded in `start()` too (a throw there aborts an entire fresh
          // boot loudly), but here it would otherwise leave `close` stale —
          // still pointing at the just-invoked OLD close function — and the
          // bot silently deaf with no subscription at all, discovered only
          // via the generic "live-apply ... failed" log. Explicit here so a
          // failure is at least clearly attributed and `close` is left in a
          // consistent state (undefined, not a double-closeable stale ref).
          close = undefined;
          // Explicit about the consequence, not just the failure: nothing
          // else self-heals this — `close` stays undefined until either
          // another bot.* save triggers a fresh reconfigure() or the
          // process restarts, and in the meantime this module receives NO
          // channel traffic at all (news/other modules are unaffected).
          ctx.warn(
            `  warning: could not re-subscribe to channels (${forLog(String(err))}). ` +
              'The bot will not receive or answer any commands until the next ' +
              'settings save or a restart.',
          );
          return;
        }

        ctx.log(
          `Commands: reconfigured — advertising ${cfg.commands.length} command(s)` +
            (cfg.handle !== undefined ? ` as @${cfg.handle}` : '') +
            `, listening in channel(s) ${cfg.channels.join(', ')}`,
        );
      } finally {
        reconfiguring = false;
      }
    },
  };

  /**
   * Check for `channel_invite` notifications since the last handled cursor
   * and join each one. Joins ONLY — see the module doc comment for why this
   * never adds the channel to `bot.channels` on its own.
   *
   * Failures are classified (`classifyInviteFailure`). A PERMANENT one (403
   * invite rejected, 400, 404, a local pre-check error) is logged and
   * skipped; the cursor moves past it. A TRANSIENT one (429, 502/503/504,
   * network/timeout) is retried on a later poll: the cursor is held just
   * below that invite's notification instead of advancing to the page's
   * newest, and invites settled above it are remembered in memory so the
   * re-fetch does not repeat them. After the first 429 no further
   * federate/join is attempted in the same poll (the node's limits are per
   * wallet). Retries are bounded by MAX_INVITE_RETRY_ATTEMPTS per invite and,
   * for a Private invite, by its own expiry margin. Since the l2-node
   * federate limits (10 per wallet per 10 min, a global bucket, 8 concurrent
   * fetches) make 429/503 a normal answer, consuming the invite on one of
   * those would silently lose it.
   */
  async function pollForInvites(ctx: BotContext, cfg: BotConfig): Promise<void> {
    const statePath = cfg.autoJoin.statePath;
    // Only the cursor is re-read from disk here — `autoAnsweredChannels` is
    // loaded once at start() and lives in memory from then on, mutated below
    // and written back at the end. Re-reading it mid-run would let a stale
    // on-disk snapshot silently undo a grant made earlier in this same
    // process's lifetime.
    const since = loadAutoJoinState(statePath, ctx.warn).lastHandledTs;
    let notifications: readonly Notification[];
    try {
      // The type filter matters, not just a nicety: an untyped page mixes
      // every notification together, and a mention fires on every command
      // invocation — for a busy bot that can crowd channel_invite out of
      // the page before this wallet ever sees it (l2-node 0.129.0 widens
      // its own scan for a type filter specifically to prevent that). The
      // max page size (200) is extra headroom on top of that, in case this
      // wallet is itself invited to many channels between polls.
      notifications = await deps.getNotifications(since, 200, 'channel_invite');
    } catch (err) {
      ctx.warn(`  warning: could not check for channel invites (${forLog(String(err))})`);
      return;
    }
    const extracted = extractChannelInvites(notifications);
    const { newestTs } = extracted;
    // Notifications re-fetched only because the cursor was held back for a
    // retry are already settled — drop them so a held cursor never re-joins
    // (or re-warns about) anything twice. Then one attempt per channel per
    // poll, with that channel's best invite.
    const invites = bestInvitePerChannel(
      extracted.invites.filter((n) => !resolvedInvites.has(inviteKey(n))),
      Date.now(),
    );
    // Always logged, including the zero-result case — otherwise there is no
    // way to tell "the poller ran and found nothing" apart from "the poller
    // never ran," "it crashed silently," or "the invite never reached the
    // node" from the operator's log alone.
    ctx.log(
      `Commands: checked for channel invites — ${notifications.length} notification(s), ` +
        `${invites.length} invite(s)`,
    );

    // Revalidate EXISTING grants every poll, not just new invites. Without
    // this, a cheap, throwaway channel — create it, invite the bot, delete
    // it (or let the bot get kicked/banned) — permanently occupies one of
    // the limited auto-answer slots forever, since nothing else ever frees
    // one: an attacker could exhaust every slot this way for the price of
    // `maxAutoAnsweredChannels` disposable channels, denying the feature to
    // every legitimate future inviter until the operator notices and hand-
    // edits the state file. `null` (gone, or membership/visibility lost) and
    // newly-encrypted (safe today — a failed msgpack decode just means no
    // reply — but a permanently dead slot regardless) both free the slot.
    // `'unreachable'` is left alone: a node hiccup must not cost a channel
    // its grant.
    let grantsChanged = false;
    for (const channelId of [...autoAnsweredChannels]) {
      let facts: ChannelFacts | null | 'unreachable';
      try {
        facts = await deps.describeChannel(channelId);
      } catch {
        continue;
      }
      if (facts === 'unreachable') continue;
      if (facts === null) {
        autoAnsweredChannels.delete(channelId);
        encryptedSince.delete(channelId);
        grantsChanged = true;
        ctx.warn(
          `  warning: channel ${channelId} is no longer visible — removed from the auto-answer ` +
            'set, freeing its slot',
        );
      } else {
        // Whether `facts.encrypted` is true (a genuinely encrypted channel,
        // waiting on a member to serve this bot a key — spec §8.1.1) or
        // false (a channel whose OWN metadata is not proof its traffic is
        // actually readable — see the schema doc comment on
        // `maxUnservedEncryptedHours`), both cases are handled identically:
        // give the channel time to prove it can decrypt at least once, via
        // `markUnservedEncrypted`/the success-clears-it path in
        // `handleMessage`, and reap the slot only if it never does within
        // the grace period. Neither an encrypted flag flip nor a metadata
        // mismatch is treated as an immediate revoke — 0.27.0's "give up on
        // first sight of encryption" logic no longer applies now that this
        // build can actually decrypt once a key arrives.
        const since = encryptedSince.get(channelId);
        const graceMs = cfg.autoJoin.maxUnservedEncryptedHours * 3_600_000;
        if (since !== undefined && Date.now() - since > graceMs) {
          autoAnsweredChannels.delete(channelId);
          encryptedSince.delete(channelId);
          grantsChanged = true;
          ctx.warn(
            `  warning: channel ${channelId} ("${forLog(facts.name)}") has carried undecryptable ` +
              `encrypted-shaped traffic for over ${cfg.autoJoin.maxUnservedEncryptedHours}h without ever ` +
              'answering a single command — removed from the auto-answer set, freeing its slot',
          );
        }
      }
    }

    /**
     * Handle one invite. `'done'` = resolved (joined, or skipped for good) —
     * the cursor may pass it. `'retry'` = a transient failure, counted as an
     * attempt; `'deferred'` = not attempted because this poll already hit a
     * 429. Both of the latter hold the cursor back so the next poll sees the
     * invite again.
     */
    const handleInvite = async (invite: ChannelInviteNotice): Promise<InviteOutcome> => {
      // A channel the operator already wrote into bot.channels answers
      // unconditionally regardless of this pipeline — nothing here can add
      // to that, so there is nothing to do beyond membership, which the
      // static join loop in start() already covers on every restart.
      // Skipped BEFORE describeChannel/joinChannel entirely: processing it
      // would waste a cap slot (or a confusing "cap reached" warning) on a
      // channel that never needed one.
      if (cfg.channels.includes(invite.channelId)) return 'done';
      // Already granted (e.g. this wallet was invited more than once, or
      // the same notification appears twice in one page) — nothing new to
      // do, and re-joining/re-logging would just be noise.
      if (autoAnsweredChannels.has(invite.channelId)) return 'done';
      // Both wire strings from a payload another wallet controls, so both
      // get the same treatment reply text and error text get elsewhere in
      // this file: `forLog` strips control characters and ANSI escapes that
      // could otherwise rewrite or hide what the operator's terminal shows.
      const invitedBy = forLog(invite.invitedBy);
      const noticeName = invite.channelName !== undefined ? forLog(invite.channelName) : undefined;
      // A failed network step: permanent ones are skipped (the cursor moves
      // past them); transient/rate-limited ones are retried on a later poll,
      // up to MAX_INVITE_RETRY_ATTEMPTS, by holding the cursor back.
      const failed = (what: string, kind: InviteFailureKind): InviteOutcome => {
        const where =
          `invited to channel ${invite.channelId}` +
          (noticeName !== undefined ? ` ("${noticeName}")` : '') +
          ` by ${invitedBy}, but ${what}`;
        if (kind === 'permanent') {
          ctx.warn(`  warning: ${where} — skipping`);
          return 'done';
        }
        if (kind === 'rate-limited') poll.rateLimited = true;
        const key = inviteKey(invite);
        const attempts = (inviteAttempts.get(key) ?? 0) + 1;
        if (attempts >= MAX_INVITE_RETRY_ATTEMPTS) {
          inviteAttempts.delete(key);
          ctx.warn(
            `  warning: ${where} — giving up after ${attempts} attempts. ` +
              'Ask for a fresh invite, or add it to bot.channels by hand.',
          );
          return 'done';
        }
        inviteAttempts.set(key, attempts);
        ctx.warn(
          `  warning: ${where} — will retry on a later poll ` +
            `(attempt ${attempts}/${MAX_INVITE_RETRY_ATTEMPTS})`,
        );
        return 'retry';
      };
      // Private-channel invite gate (l2-node 0.140.0+, spec 05 §8.4): a
      // Private join must carry the signed invite, so one with no usable
      // invite (none attached, malformed, or expired by the client margin)
      // is skipped HERE rather than sent to be rejected. Checked twice:
      // before federating (privacy judged by the id namespace — the channel
      // is unknown locally) and again after describing it (its own record
      // decides). Not retried: the cursor advances past it like any other
      // skipped invite; the inviter can send a fresh one.
      const skipUnusablePrivate = (knownPrivate: boolean | undefined): boolean => {
        if (!isPrivateChannel(invite.channelId, knownPrivate)) return false;
        if (inviteUsable(invite, Date.now())) return false;
        ctx.warn(
          `  warning: invited to private channel ${invite.channelId}` +
            (noticeName !== undefined ? ` ("${noticeName}")` : '') +
            ` by ${invitedBy}, but ${unusableInviteReason(invite)} — skipping. ` +
            'Ask a member to invite this wallet again.',
        );
        return true;
      };

      let facts: ChannelFacts | null | 'unreachable';
      try {
        facts = await deps.describeChannel(invite.channelId);
      } catch (err) {
        // Not part of describeChannel's documented contract today (every
        // real implementation resolves to null/'unreachable' instead of
        // rejecting), but this loop must not let one bad invite abort the
        // rest of the page — or skip saving the cursor for invites already
        // handled above it.
        return failed(`could not check it (${forLog(String(err))})`, classifyInviteFailure(err));
      }
      if (facts === 'unreachable') {
        return failed('could not reach the node to check it', 'transient');
      }
      if (facts === null && invite.anchorNode !== undefined) {
        if (skipUnusablePrivate(undefined)) return 'done';
        // This wallet's own node has never heard of the channel — the common
        // case for a brand-new private channel, since private channels are
        // host-node-scoped and only federate (replicate) on demand.
        // `anchor_node` names the host; federate from there, then retry the
        // describe once. A failure here (bad/unreachable host, this wallet's
        // federation cap reached) is treated exactly like the pre-existing
        // "cannot see it" case below, not a reason to abort the whole poll.
        if (ctx.config.posting.dryRun) {
          ctx.log(
            `  [dry run] would federate channel ${invite.channelId} from ${forLog(invite.anchorNode)}`,
          );
          return 'done';
        }
        // A 429 earlier in this poll: the limit is per wallet, so every
        // further federate/join now would just be refused too. Not an attempt.
        if (poll.rateLimited) return 'deferred';
        try {
          // The invite goes along whenever it is usable: federating is the
          // private-channel path, and l2-node 0.140.0+ answers 403 to a
          // caller who is neither a member nor carrying a valid invite. The
          // same bytes go to the join below.
          if (inviteUsable(invite, Date.now())) {
            await deps.federateChannel(invite.channelId, invite.anchorNode, { invite: invite.invite });
          } else {
            await deps.federateChannel(invite.channelId, invite.anchorNode);
          }
        } catch (err) {
          return failed(
            `could not federate it from its host (${forLog(String(err))})`,
            classifyInviteFailure(err),
          );
        }
        try {
          facts = await deps.describeChannel(invite.channelId);
        } catch (err) {
          return failed(
            `could not check it after federating (${forLog(String(err))})`,
            classifyInviteFailure(err),
          );
        }
        if (facts === 'unreachable') {
          return failed('could not reach the node to re-check it after federating', 'transient');
        }
      }
      if (facts === null) {
        ctx.warn(
          `  warning: invited to channel ${invite.channelId}` +
            (noticeName !== undefined ? ` ("${noticeName}")` : '') +
            ` by ${invitedBy}, but this wallet cannot see it — skipping`,
        );
        return 'done';
      }
      if (skipUnusablePrivate(facts.isPrivate)) return 'done';
      // Only a Private join carries the invite. A public/ReadPublic channel
      // needs none, and attaching one anyway would let a malformed or
      // mis-targeted invite (which the SDK pre-check rejects) break a join
      // that would otherwise just work.
      const proof = facts.isPrivate ? invite.invite : undefined;
      const name = forLog(facts.name);
      // Joined regardless of `facts.encrypted` — an explicit invite is a
      // channel owner asking for this wallet specifically, with no
      // confirmation step on this wallet's side anywhere in the pipeline.
      // Whether it's ALSO granted an answer slot below no longer depends on
      // that flag either: this build can decrypt/reply once a member's
      // client serves it a key (channelKeys.ts), so an encrypted invite is
      // treated exactly like a plaintext one — granted the same as any
      // other, subject to the same cap, and left to `handleMessage`'s
      // decrypt-and-retry / `maxUnservedEncryptedHours` reap to sort out
      // whether it ever actually becomes usable.
      if (ctx.config.posting.dryRun) {
        ctx.log(`  [dry run] would join channel ${invite.channelId} ("${name}"), invited by ${invitedBy}`);
        return 'done';
      }
      if (poll.rateLimited) return 'deferred';
      try {
        if (proof !== undefined) {
          await deps.joinChannel(invite.channelId, { invite: proof });
        } else {
          await deps.joinChannel(invite.channelId);
        }
      } catch (err) {
        return failed(`could not join it (${forLog(String(err))})`, classifyInviteFailure(err));
      }

      if (!cfg.autoJoin.answerInvitedChannels) {
        ctx.log(
          `Commands: joined channel ${invite.channelId} ("${name}"), invited by ${invitedBy}. ` +
            'Add it to bot.channels to answer commands there too.',
        );
        return 'done';
      }
      // Not `!autoAnsweredChannels.has(...) && ...` — an already-granted
      // channel was already skipped above, so reaching here means this IS a
      // new grant candidate and only the cap itself needs checking.
      if (autoAnsweredChannels.size >= cfg.autoJoin.maxAutoAnsweredChannels) {
        ctx.warn(
          `  warning: joined channel ${invite.channelId} ("${name}"), invited by ${invitedBy}, but ` +
            `the auto-answer cap (${cfg.autoJoin.maxAutoAnsweredChannels}) is reached — membership ` +
            'only. This channel is NOT retried automatically — raising the cap only helps future ' +
            'invites. To answer here, either have the owner invite again after raising ' +
            'bot.autoJoin.maxAutoAnsweredChannels, or add it to bot.channels by hand.',
        );
        return 'done';
      }
      autoAnsweredChannels.add(invite.channelId);
      ctx.log(
        `Commands: joined channel ${invite.channelId} ("${name}"), invited by ${invitedBy}, and ` +
          'will now answer commands there too.' +
          (facts.encrypted
            ? ' It is end-to-end encrypted — answering there starts once a member\'s client serves ' +
              'this bot the current channel key (spec §8.1.1); until then it will wait.'
            : ''),
      );
      return 'done';
    };

    const poll = { rateLimited: false };
    /** Earliest notification timestamp that must be fetched again next poll. */
    let holdBelow: number | null = null;
    for (const invite of invites) {
      const outcome = await handleInvite(invite);
      if (outcome === 'done') {
        // Every notification for this channel on the page is settled by the
        // one attempt made with its best invite.
        for (const n of extracted.invites) {
          if (n.channelId !== invite.channelId) continue;
          resolvedInvites.set(inviteKey(n), n.timestamp);
          inviteAttempts.delete(inviteKey(n));
        }
      } else if (holdBelow === null || invite.timestamp < holdBelow) {
        holdBelow = invite.timestamp;
      }
    }
    // Saved when EITHER the cursor advanced OR cleanup freed a slot — a
    // cleanup-only run (no new notifications this poll) must still persist
    // the freed slot, or a restart before the next new invite would restore
    // the stale, now-invalid grant right back from disk. The cursor itself
    // only ever advances to `newestTs`; when there is nothing new to advance
    // to, the existing `since` is kept rather than reset.
    //
    // An invite that failed transiently (or was deferred after a 429) holds
    // the cursor just below its own notification, so the next poll fetches
    // it again — never past it. Already-settled notifications above it are
    // filtered out via `resolvedInvites` on the re-fetch. Bounded: every
    // poll that holds the cursor counted an attempt on some invite, and each
    // invite gives up after MAX_INVITE_RETRY_ATTEMPTS.
    let cursor = newestTs ?? since;
    if (holdBelow !== null) cursor = Math.max(since, Math.min(cursor, holdBelow - 1));
    if (newestTs !== null || grantsChanged) {
      persistGrants(ctx, cfg, cursor);
    }
    // Entries below the cursor can never be fetched again — drop them, so
    // both maps stay bounded by what one held-back page can contain.
    for (const [key, ts] of resolvedInvites) if (ts < cursor) resolvedInvites.delete(key);
    for (const key of inviteAttempts.keys()) {
      const ts = Number(key.slice(key.indexOf(':') + 1));
      if (!(ts >= cursor)) inviteAttempts.delete(key);
    }
  }

  /**
   * Persist `autoAnsweredChannels`/`encryptedSince`, preserving whatever
   * cursor value is given (or the currently-persisted one, if the caller has
   * no fresher value) — the single write path both `pollForInvites` and
   * `handleMessage`'s encrypted-tracking transitions go through, so the
   * cursor is never accidentally clobbered by a save that has nothing new to
   * say about it.
   */
  function persistGrants(ctx: BotContext, cfg: BotConfig, cursorTs?: number): void {
    const statePath = cfg.autoJoin.statePath;
    const lastHandledTs = cursorTs ?? loadAutoJoinState(statePath, ctx.warn).lastHandledTs;
    saveAutoJoinState(statePath, {
      lastHandledTs,
      answerChannelIds: [...autoAnsweredChannels],
      encryptedSince: Object.fromEntries(encryptedSince),
    });
  }

  async function handleMessage(
    ctx: BotContext,
    cfg: BotConfig,
    envelope: Envelope,
  ): Promise<void> {
    if (!running) return;

    // Length-guard the two node-supplied strings this module RETAINS. Both end
    // up as keys in bounded collections — `author` in the rate-limiter map
    // (10,000 entries) and `msg_id` in the dedup set (2,048) — and those bounds
    // count entries, not bytes. A bech32 address is ~62 characters and a msg_id
    // is a hex digest, so anything longer is not a real one; without this, a
    // hostile or compromised node could park gigabytes in maps that look
    // correctly bounded.
    const author = envelope.author;
    if (typeof author !== 'string' || author.length === 0 || author.length > MAX_ID_CHARS) return;
    const msgId =
      typeof envelope.msg_id === 'string' &&
      envelope.msg_id.length > 0 &&
      envelope.msg_id.length <= MAX_ID_CHARS
        ? envelope.msg_id
        : undefined;

    const me = ctx.publisher.address;
    // Never answer our own messages. Without this a reply that itself begins
    // with "/" — or any future command that echoes input — loops forever.
    if (author === me) return;

    // Only a NEW chat message. `broadcast_channel_message` carries edits,
    // reactions and deletes under the same frame type, and an edit payload holds
    // the full replacement text — so without this, editing a message to start
    // with "/about" produces a fresh reply every time it is edited.
    if (!isChatMessage(envelope.msg_type)) return;

    const channelId = envelope.channel_id;
    if (channelId === undefined) return;
    // This is the ONLY channel lock, not a second one: the node's public
    // WebSocket audience is everyone, so every public-channel message on the
    // node reaches this bot regardless of what it subscribed to. Checked before
    // any decoding, so out-of-scope traffic costs almost nothing.
    //
    // `cfg.channels` is what the operator wrote down by hand, uncapped;
    // `autoAnsweredChannels` is what an invite earned, capped at
    // `maxAutoAnsweredChannels` — see the module doc comment. Checked once,
    // not re-checked after the decrypt `await` below: `pollForInvites`'s
    // revalidation could in principle free this exact channel's slot while
    // this call is mid-flight, letting one reply through for a channel
    // whose grant was just revoked. Accepted — no key exposure, no
    // cross-boundary write, and it costs at most one message.
    if (!cfg.channels.includes(channelId) && !autoAnsweredChannels.has(channelId)) return;

    // Re-delivery is normal — a reconnect replays, and the same frame reaches
    // every connection. Answering twice doubles the quota spend and looks like
    // a malfunctioning bot.
    if (msgId !== undefined && answered.has(msgId)) return;

    // The text is NOT on the envelope. The node enriches the frame with msg_id,
    // author and channel_id and nothing else; the content and the mention list
    // live inside `payload` as msgpack bytes, which is why the SDK's
    // `parseCommand` takes a decoded object rather than an envelope. Decoding is
    // a trust boundary — see payload.ts.
    const decoded = decodeChatPayload(envelope.payload);
    const mentions = decoded.mentions;
    let content: string | null = decoded.content;

    if (decoded.encrypted) {
      // A genuinely v2-encrypted message — decrypt it rather than give up.
      // (0.27.0 gave up permanently here, self-revoking the auto-answer
      // grant, because that build had no channel-key support at all and
      // could never recover. This build can: the only reason to still be
      // unable to read a message is that no other member's client has yet
      // wrapped the current epoch key to this device (spec §8.1.1) — which
      // resolves itself the moment one comes online, so the grant must stay
      // intact and this must keep trying on every subsequent message.)
      if (decoded.encContent === null || decoded.encNonce === null || decoded.keyEpoch === null) {
        // Malformed enc fields (wrong type/size) — never a case a real,
        // node-accepted message produces, so this is not worth a decrypt
        // round trip.
        markUnservedEncrypted(ctx, cfg, channelId);
        warnKeyWait(ctx, channelId, 'a malformed encrypted message');
        return;
      }
      // A throw (a non-404 node error, a network timeout, anything the
      // implementation didn't normalize into 'error') must be treated the
      // same as a genuine decrypt failure, not silently skip
      // `markUnservedEncrypted`. `key_epoch` on the incoming message is
      // fully attacker-controlled (see payload.ts), so a crafted value that
      // makes the node answer with something other than a clean 404 would
      // otherwise let a channel dodge the unserved-encrypted reap forever —
      // exactly the slot-squat `maxUnservedEncryptedHours` exists to close.
      let outcome: { text: string } | 'waiting' | 'error';
      try {
        outcome = await deps.decryptChannelText(
          channelId,
          decoded.encContent,
          decoded.encNonce,
          decoded.keyEpoch,
        );
      } catch (err) {
        markUnservedEncrypted(ctx, cfg, channelId);
        warnKeyWait(
          ctx,
          channelId,
          `a decrypt attempt that failed outright (${err instanceof Error ? err.message : String(err)})`,
        );
        return;
      }
      if (outcome === 'waiting') {
        markUnservedEncrypted(ctx, cfg, channelId);
        warnKeyWait(ctx, channelId, 'no channel key delivered to this bot yet');
        return;
      }
      if (outcome === 'error') {
        markUnservedEncrypted(ctx, cfg, channelId);
        warnKeyWait(ctx, channelId, 'a message that failed to decrypt with the key this bot has');
        return;
      }
      // Proven readable — a channel that answers even once is exempt from
      // the unserved-encrypted reap regardless of how long it then goes
      // quiet (see the schema doc comment on `maxUnservedEncryptedHours`).
      if (encryptedSince.delete(channelId)) persistGrants(ctx, cfg);
      content = outcome.text;
    }
    if (content === null) return;

    const parsed = parseCommand({ content, mentions }, me, cfg.handle ?? null);
    if (parsed === null || !parsed.addressed) return;

    // `bot.commands` is the single source of truth for BOTH the advertised
    // descriptor and what actually gets answered. Dispatching on the handler
    // table alone would answer commands the operator deliberately did not
    // declare — and `/topic` against an undeclared handler is an exact-match
    // oracle over the operator's private topic list, one guess at a time.
    if (!cfg.commands.some((c) => c.name === parsed.name)) return;

    const handler = handlers.get(parsed.name);
    // Fall through SILENTLY on a command we do not implement. A bare `/foo`
    // with no handle and no mentions is `addressed` for EVERY bot in the
    // channel — none can tell it was meant for another — so replying "unknown
    // command" makes a three-bot channel answer every typo three times.
    if (handler === undefined) return;

    const now = Date.now();
    const decision = limiter!.check(author, now, handler.cost ?? 1);
    if (decision.kind === 'deny-silent') return;
    if (decision.kind === 'deny-notify') {
      // The notice is itself a chat message and costs node quota, so it goes
      // through the same budget as a real reply. When the budget is gone the
      // notice is dropped: spending the last of the wallet's quota to announce
      // that the quota is gone is the amplifier trap in its purest form.
      await send(
        ctx,
        channelId,
        author,
        'You are sending commands faster than I can answer them — try again shortly.',
        now,
      );
      return;
    }

    // Checked BEFORE running the handler, not after. A handler may spend an AI
    // call or an upstream API quota, and paying for an answer that can never be
    // delivered is pure waste.
    //
    // A peek is not a reservation: concurrent invocations can all see the last
    // slot and all run their handlers, and only one will get to send. The cap
    // still holds (consume re-checks), so this is a wasted-work guarantee that
    // is sequential-only — worth tightening into a real reservation if a handler
    // ever costs money per call.
    if (!nodeBudget!.peek(now)) {
      warnBudgetExhausted(ctx, now);
      return;
    }

    // Recorded BEFORE the handler runs, not after. A slow handler would
    // otherwise leave a window in which a re-delivery is answered a second time,
    // spending a second quota slot.
    //
    // The trade-off, stated so it is a decision rather than an oversight: if the
    // reply then fails to send, this message is never answered. That is the
    // right way round — WebSocket re-delivery is a reconnect replaying history,
    // not a retry mechanism, so treating it as one would mean double-answering
    // every message after every reconnect. A user whose answer was lost can type
    // the command again, which arrives with a new id.
    if (msgId !== undefined) remember(msgId);

    const result = await handler.run(parsed.args);
    if (result === null) return;
    const text = typeof result === 'string' ? result : result.text;
    const buttons = typeof result === 'string' ? undefined : result.buttons;

    // A press (viaButton + a reply_to pointing at the message the button
    // row was displayed on) EDITS that message in place instead of posting
    // a new one — the in-place-menu-edit worked example (protocol §3.7,
    // §2.6). `sendEdit` itself falls back to a fresh reply if the edit
    // fails (stale window, or a node/network error).
    //
    // SECURITY (audit, BLOCKING): `viaButton`/`replyTo` alone are NOT
    // enough to authorize an edit — both are attacker-controlled, and the
    // node's own authorship check does not verify the target actually
    // carried a button row, nor that its channel matches this one. Only
    // dispatch to `sendEdit` when `replyTo` is a message THIS bot recorded
    // as button-bearing (`buttonMessageChannels`, populated by `send`
    // below) AND that record's channel matches the channel the press
    // arrived in — see the map's own doc comment for the full attack this
    // closes.
    const recordedChannel = decoded.viaButton && decoded.replyTo !== null
      ? buttonMessageChannels.get(decoded.replyTo)
      : undefined;
    if (recordedChannel !== undefined && recordedChannel === channelId) {
      await sendEdit(ctx, channelId, decoded.replyTo!, author, text, Date.now(), buttons);
      return;
    }
    await send(ctx, channelId, author, text, Date.now(), buttons);
  }

  /**
   * Record that THIS bot posted `msgId` (carrying a button row) in
   * `channelId` — see `buttonMessageChannels`'s own doc comment for why
   * this is the actual authorization gate for an in-place edit, not
   * `viaButton`/`replyTo` alone.
   */
  function rememberButtonMessage(msgId: string, channelId: number): void {
    // Same length guard `handleMessage` already applies to every other
    // node-supplied id (`author`, `envelope.msg_id`) before retaining it —
    // `sent.msgId` here comes from this bot's OWN POST response, so it is
    // not hostile-input in the way an incoming envelope's fields are, but
    // it is still node-supplied and unvalidated in shape; matching the
    // existing guard keeps this map consistent with the file's own
    // documented threat model rather than being the one unbounded-string
    // key in it.
    if (typeof msgId !== 'string' || msgId.length === 0 || msgId.length > MAX_ID_CHARS) return;
    if (buttonMessageChannels.size >= MAX_BUTTON_MESSAGES) {
      const oldest = buttonMessageChannels.keys().next();
      if (!oldest.done) buttonMessageChannels.delete(oldest.value);
    }
    buttonMessageChannels.set(msgId, channelId);
  }

  /** Record an answered message id, evicting the oldest once the bound is hit. */
  function remember(msgId: string): void {
    if (answered.size >= MAX_ANSWERED) {
      // Set iteration is insertion order, so the first key is the oldest.
      const oldest = answered.values().next();
      if (!oldest.done) answered.delete(oldest.value);
    }
    answered.add(msgId);
  }

  /**
   * Record the first time an auto-answer-granted channel shows encrypted-
   * shaped traffic it cannot read, starting the `maxUnservedEncryptedHours`
   * grace period `pollForInvites` reaps against. A no-op — deliberately not
   * a per-message timestamp bump — for `cfg.channels` (the operator's own
   * uncapped list, never subject to reaping) and for a channel that already
   * has an earlier unserved timestamp recorded (only the FIRST occurrence
   * starts the clock; a later one must not keep pushing it back forever).
   */
  function markUnservedEncrypted(ctx: BotContext, cfg: BotConfig, channelId: number): void {
    if (!autoAnsweredChannels.has(channelId)) return;
    if (encryptedSince.has(channelId)) return;
    encryptedSince.set(channelId, Date.now());
    persistGrants(ctx, cfg);
  }

  /**
   * Say once per channel per window — not per message — that this channel's
   * encrypted traffic could not be read. A busy encrypted channel with no
   * key yet would otherwise log on every single message it receives.
   */
  function warnKeyWait(ctx: BotContext, channelId: number, reason: string): void {
    const now = Date.now();
    const last = keyWaitWarnedAt.get(channelId) ?? 0;
    if (now - last < 10 * 60_000) return;
    if (keyWaitWarnedAt.size >= MAX_KEY_WAIT_WARNED && !keyWaitWarnedAt.has(channelId)) {
      const oldest = keyWaitWarnedAt.keys().next();
      if (!oldest.done) keyWaitWarnedAt.delete(oldest.value);
    }
    keyWaitWarnedAt.set(channelId, now);
    ctx.warn(
      `  warning: channel ${channelId} is end-to-end encrypted and this bot could not answer — ${reason}. ` +
        'It remains a member and will keep trying on every new message; this resolves itself once ' +
        'another member\'s client is online there and serves the current channel key.',
    );
  }

  /**
   * Say once — not per message — that the reply budget is spent.
   *
   * Silent exhaustion is the failure an operator cannot diagnose: the bot simply
   * stops answering, with no log line, and the first signal is a user reporting
   * it. Once per burst window is enough to explain it without becoming a flood
   * of its own.
   */
  function warnBudgetExhausted(ctx: BotContext, now: number): void {
    if (now - budgetWarnedAt < 10 * 60_000) return;
    budgetWarnedAt = now;
    ctx.warn(
      '  warning: command reply budget spent for now — not answering until it refills ' +
        `(${nodeBudget!.remainingToday(now)} reply slots left today). ` +
        'Raise bot.rateLimit.maxShareOfNodeBudget to give commands more of the wallet quota, ' +
        'at the cost of headroom reserved for posting.',
    );
  }

  /**
   * Send one chat message, honouring dry-run and the node-side quota.
   *
   * Every outbound message in this module goes through here — replies and
   * throttle notices alike — so there is exactly one place where the wallet's
   * quota can be spent.
   */
  async function send(
    ctx: BotContext,
    channelId: number,
    to: string,
    text: string,
    now: number,
    buttons?: ButtonRow[],
  ): Promise<void> {
    if (!running) return;
    // Consumed in dry run too. The budget is what stops handlers running
    // unthrottled, and a dry run that skips it does not exercise the behaviour
    // it exists to preview.
    // Consumed BEFORE the network call, so a send that then fails still costs a
    // slot. Deliberate: the slot models the node's own quota, and a request that
    // reached the node counts against it whether or not we liked the response.
    // Consuming afterwards would let a run of failures spend the real quota
    // while this budget believed it was untouched.
    if (!nodeBudget!.consume(now)) {
      warnBudgetExhausted(ctx, now);
      return;
    }
    if (ctx.config.posting.dryRun) {
      // Dry run means "nothing reaches the network". A command reply is a real
      // post under the bot's real wallet, so it is not exempt — an operator
      // testing a config would otherwise be posting to a live channel.
      //
      // Control characters are stripped: the reply can contain text an attacker
      // chose, and this goes to the operator's terminal, where ANSI escapes can
      // rewrite what they see.
      ctx.log(`  [dry run] would reply in channel ${channelId}: ${forLog(text)}`);
      return;
    }
    // Omit the trailing argument entirely rather than passing an explicit
    // `undefined` — keeps `deps.reply`'s call shape for the common,
    // buttonless case identical to before this feature existed.
    const sent =
      buttons !== undefined
        ? await deps.reply(channelId, text, [to], buttons)
        : await deps.reply(channelId, text, [to]);
    // Record this as an editable card ONLY when it actually carries buttons
    // — see `buttonMessageChannels`'s doc comment for why this is the real
    // authorization gate for a future in-place edit of it.
    if (buttons !== undefined) rememberButtonMessage(sent.msgId, channelId);
  }

  /**
   * Edit a message THIS bot previously posted, in place — the button
   * lifecycle mechanism's other half (protocol §3.7, §2.6): a bot swaps a
   * card's text/buttons on press rather than posting a fresh reply every
   * time. Callers only reach this function once `handleMessage` has already
   * confirmed `msgId` is a message THIS bot recorded as button-bearing in
   * THIS channel (`buttonMessageChannels`) — this is the real authorization
   * gate; the node's own authorship check on the resulting `ChatEdit` is
   * necessary but not sufficient on its own (see that map's doc comment).
   *
   * On failure — the edit window elapsed, or a node/network error — falls
   * back to posting a fresh reply, so a stale target never means the
   * invoker gets no answer at all. The fallback consumes its OWN budget
   * slot (security audit, WARNING): the failed edit attempt and the
   * fallback reply are each a real request that reached the node, so each
   * spends the quota slot that models exactly that, matching `send`'s own
   * documented invariant ("a request that reached the node counts against
   * it whether or not we liked the response") — charging only one slot for
   * two node requests would let a crafted press (any legitimate button
   * press whose edit happens to lose the 30-minute race, not just a hostile
   * one) drive roughly double the request rate the budget believes it caps.
   */
  async function sendEdit(
    ctx: BotContext,
    channelId: number,
    msgId: string,
    to: string,
    text: string,
    now: number,
    buttons?: ButtonRow[],
  ): Promise<void> {
    if (!running) return;
    if (!nodeBudget!.consume(now)) {
      warnBudgetExhausted(ctx, now);
      return;
    }
    if (ctx.config.posting.dryRun) {
      ctx.log(`  [dry run] would edit message ${msgId} in channel ${channelId}: ${forLog(text)}`);
      return;
    }
    const edited =
      buttons !== undefined
        ? await deps.editReply(channelId, msgId, text, buttons)
        : await deps.editReply(channelId, msgId, text);
    if (edited) return;

    // Logged before the budget check but worded not to promise the fallback
    // actually happens — `warnBudgetExhausted` below can still drop it
    // (and its own 10-minute de-dup can suppress that second line), so a
    // reader must not take "posting a fresh reply instead" as confirmation.
    ctx.warn(
      `  warning: could not edit message ${msgId} in channel ${channelId} (expired, or a node ` +
        'error) — will try a fresh reply instead.',
    );
    const fallbackNow = Date.now();
    if (!nodeBudget!.consume(fallbackNow)) {
      warnBudgetExhausted(ctx, fallbackNow);
      return;
    }
    const sent =
      buttons !== undefined
        ? await deps.reply(channelId, text, [to], buttons)
        : await deps.reply(channelId, text, [to]);
    if (buttons !== undefined) rememberButtonMessage(sent.msgId, channelId);
  }
}
