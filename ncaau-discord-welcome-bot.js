
const fs = require('node:fs');
const net = require('node:net');
const {
  Client, GatewayIntentBits, Events, Partials, SlashCommandBuilder, MessageType, SystemChannelFlagsBitField, Status,
} = require('discord.js');

// ---------------- CONFIG ----------------
const TOKEN       = process.env.DISCORD_TOKEN;  // From .env file
const GUILD_ID    = process.env.GUILD_ID;    // NCAAU Discord SERVER id
const CHANNEL_ID  = process.env.CHANNEL_ID;  // 👋-welcome-committee CHANNEL id
const ROLE_ID     = process.env.ROLE_ID;     // Welcome Committee ROLE id
const INTRO_ID    = process.env.INTRO_CHANNEL_ID; // 👋-introductions CHANNEL id (optional -- blank turns the watch off)
const LOCK_PORT   = Number(process.env.LOCK_PORT); // Local port that keeps a second copy of the bot from starting
const STATE_FILE  = './welcome-data.json';
const UPTIME_FILE = './uptime-log.json';
const WEEKLY_DAY  = 1;  // Weekly summary day: 0=Sun, 1=Mon ... 6=Sat
const WEEKLY_HOUR = 9;  // Weekly summary hour (24h), in the HOST machine's local time
const INTRO_DAYS  = 30; // Only announce an intro post (or first post elsewhere) from someone who joined within this many days
const ANNOUNCE_OTHER_POSTS = true; // Notify the greeter of a newcomer's first post outside 👋-introductions (false = count it in stats only)
const CATCHUP_DAYS = 7;  // After downtime, look back this many days for joins missed while the bot was down (0 turns it off)
const CATCHUP_MAX  = 10; // Announce at most this many missed joins at once, so a lost state file can't flood the channel
const DOWNTIME_NOTICE_MINUTES = 5; // Post a "back online" notice after being offline at least this long (0 turns it off)
// ----------------------------------------

for (const [name, value] of Object.entries({ DISCORD_TOKEN: TOKEN, GUILD_ID, CHANNEL_ID, ROLE_ID, LOCK_PORT: process.env.LOCK_PORT })) {
  if (!value) {
    console.error(`ERROR: ${name} is missing from .env`);
    process.exit(1);
  }
}
if (!Number.isInteger(LOCK_PORT) || LOCK_PORT < 1 || LOCK_PORT > 65535) {
  console.error(`ERROR: LOCK_PORT in .env must be a whole number from 1 to 65535 (it's "${process.env.LOCK_PORT}")`);
  process.exit(1);
}

const REACHED_OUT      = '✅'; // U+2705
const REPLIED          = '🗨'; // U+1F5E8 (FE0F variation selector stripped) -- DM replies only
const POSTED_INTRO     = '👋'; // posted in 👋-introductions (tracked by the bot, no reaction)
const POSTED_ELSEWHERE = '✍️'; // posted in any other channel (tracked by the bot, no reaction); FE0F makes it display as an emoji
const normalizeEmoji = (name) => (name ? name.replace(/\uFE0F/g, '') : name);

// The emojis the bot pre-adds to each prompt.
// Discord refuses to add an unqualified emoji as a reaction, 
// hence putting back the variation selector \uFE0F for REPLIED.
const PREADD = [REACHED_OUT, `${REPLIED}\uFE0F`];

// ---- Persistent state ----
let data = { rotation: {}, welcomes: {}, snoozed: {}, lastWeekly: '' };
try {
  const loaded = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  data = {
    rotation: loaded.rotation ?? {},
    welcomes: loaded.welcomes ?? {},
    snoozed: loaded.snoozed ?? {},
    lastWeekly: loaded.lastWeekly ?? '',
  };

  const RENAMED = { onDutyId: 'greeterId', memberId: 'newbieId', username: 'newbieName' };
  for (const rec of Object.values(data.welcomes)) {
    for (const [was, now] of Object.entries(RENAMED)) {
      if (rec[now] === undefined && was in rec) {
        rec[now] = rec[was];
        delete rec[was];
      }
    }
  }
} catch {
  // First run is unreadable. Start fresh.
}
function saveData() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Could not save state:', e);
  }
}

// ---- Uptime log ----
// Kept apart from welcome-data.json since it's rewritten much more often.
// Each session is [start, end] in ms: a stretch the bot was connected to Discord.
// droppedUpMs is the total uptime of sessions since dropped from the log, kept for the all-time figure.
let uptime = { trackingSince: null, sessions: [], droppedUpMs: 0 };
try {
  const loaded = JSON.parse(fs.readFileSync(UPTIME_FILE, 'utf8'));
  uptime = {
    trackingSince: loaded.trackingSince ?? null,
    sessions: loaded.sessions ?? [],
    droppedUpMs: loaded.droppedUpMs ?? 0,
  };
} catch {
  // First run, or unreadable. Tracking starts now.
}
let uptimeSavedAt = 0;
function saveUptime() {
  uptimeSavedAt = Date.now();
  try {
    fs.writeFileSync(UPTIME_FILE, JSON.stringify(uptime));
  } catch (e) {
    console.error('Could not save uptime log:', e);
  }
}

// Aside from stats commands, only committee members can run slash commands
function isCommittee(interaction) {
  const roles = interaction.member?.roles;
  if (!roles) return false;
  return Array.isArray(roles) ? roles.includes(ROLE_ID) : roles.cache.has(ROLE_ID);
}

const INDEFINITE = 'indefinite'; // data.snoozed value for a snooze with no return date

function isSnoozed(userId) {
  const until = data.snoozed[userId];
  if (until === INDEFINITE) return true;
  return !!until && new Date().toISOString().slice(0, 10) < until;
}

// Rotation order: longest-waiting first (never-assigned counts as 0); snoozed members excluded
function rotationOrder(committee) {
  return [...committee.values()]
    .filter((m) => !isSnoozed(m.id))
    .sort((a, b) => {
      const ta = data.rotation[a.id] ?? 0;
      const tb = data.rotation[b.id] ?? 0;
      return ta !== tb ? ta - tb : a.id.localeCompare(b.id);
    });
}

const RULE = '━'.repeat(28);

// Shared stats text for /stats and the weekly post
function buildStatsText(days, title) {
  const cutoff = Date.now() - days * 86400000;
  const records = Object.values(data.welcomes).filter((r) => r.joinedAt >= cutoff);
  const joins = records.length;
  if (joins === 0) {
    return [RULE, title, `No joins recorded in the last ${days} day${days === 1 ? '' : 's'}.`, RULE].join('\n');
  }
  const reached = records.filter((r) => r.reachedOut).length;
  const replied = records.filter((r) => r.replied).length;
  const intros  = records.filter((r) => r.introPostedAt).length;
  const others  = records.filter((r) => r.otherPostedAt).length;
  const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
  const lines = [
    RULE,
    title,
    `New joins: ${joins}`,
    `✅ Reached out: ${reached} (${pct(reached, joins)}% of joins)`,
    `🗨 Replied by DM: ${replied} (${pct(replied, joins)}% of joins · ${pct(replied, reached)}% of those contacted)`,
  ];
  // Counted by the bot itself, not from reactions -- so it's only shown when the watch is on.
  if (INTRO_ID) lines.push(`${POSTED_INTRO} Posted an intro: ${intros} (${pct(intros, joins)}% of joins)`);
  lines.push(`${POSTED_ELSEWHERE} Posted in another channel: ${others} (${pct(others, joins)}% of joins)`);
  lines.push(RULE);
  return lines.join('\n');
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,          // privileged -- toggle ON in the Dev Portal
    GatewayIntentBits.GuildMessageReactions, // standard -- no portal toggle
    GatewayIntentBits.GuildMessages,         // standard -- needed to see newcomers' posts in 👋-introductions and elsewhere
  ],
  partials: [Partials.Message, Partials.Reaction, Partials.User], // catch reactions on uncached msgs
});

// ---- Slash command definitions ----
const welcomeCommand = new SlashCommandBuilder()
  .setName('welcome')
  .setDescription('Welcome Committee tools.')
  .addSubcommand((sub) =>
    sub.setName('snooze')
      .setDescription('Pauses someone from the rotation until DATE (YYYY-MM-DD), or indefinitely if no date.')
      .addUserOption((opt) => opt.setName('user').setDescription('Member to snooze.').setRequired(true))
      .addStringOption((opt) => opt.setName('until').setDescription('Return date (YYYY-MM-DD). Leave blank for no return date.'))
  )
  .addSubcommand((sub) =>
    sub.setName('unsnooze')
      .setDescription('Cancels the snooze early: Returns someone to the rotation.')
      .addUserOption((opt) => opt.setName('user').setDescription('Member to unsnooze.').setRequired(true))
  )
  .addSubcommand((sub) =>
    sub.setName('skiptoback')
      .setDescription('Moves them to the back of the rotation queue.')
      .addUserOption((opt) => opt.setName('user').setDescription('Committee member.').setRequired(true))
  )
  .addSubcommand((sub) =>
    sub.setName('skiptofront')
      .setDescription('Moves them to the front of the rotation queue.')
      .addUserOption((opt) => opt.setName('user').setDescription('Committee member.').setRequired(true))
  )
  .addSubcommand((sub) =>
    sub.setName('rotation')
      .setDescription('Shows the full rotation queue and any snoozes.')
  )
  .addSubcommand((sub) =>
    sub.setName('whosup')
      .setDescription("Shows who's next in the welcome rotation.")
  )
  .addSubcommand((sub) =>
    sub.setName('pairs')
      .setDescription('Shows which committee member greeted which new members, from the ✅ reactions.')
      .addIntegerOption((opt) =>
        opt.setName('days').setDescription('Or for the last how many days? (Default is 30.)').setMinValue(1)
      )
  )
  .addSubcommand((sub) =>
    sub.setName('stats')
      .setDescription('Shows joins, reach-outs, DM replies, intro posts, and posts elsewhere for the last 30 days.')
      .addIntegerOption((opt) =>
        opt.setName('days').setDescription('Or for the last now many days? (Default is 30.)').setMinValue(1)
      )
  )
  .addSubcommand((sub) =>
    sub.setName('uptime')
      .setDescription("Shows the percent of time the bot has been online over the last day, week, year, and all time.")
  )
  .addSubcommand((sub) =>
    sub.setName('deletemsg')
      .setDescription("Deletes one of the bot's own messages, by message ID or message link.")
      .addStringOption((opt) =>
        opt.setName('message').setDescription('Message ID, or the message link (right-click the message > Copy Message ID/Link).').setRequired(true)
      )
      .addChannelOption((opt) =>
        opt.setName('channel').setDescription('Channel the message is in. (Default: this channel, then the welcome channel.)')
      )
  );

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  let guild;
  try {
    guild = await c.guilds.fetch(GUILD_ID);
    await guild.commands.set([welcomeCommand.toJSON()]);
    console.log('The welcome-bot is on duty.');
    console.log('To see a list of commands, use /welcome in Discord.');
  } catch (e) {
    console.error('ERROR during startup -- check GUILD_ID and bot permissions:', e);
    process.exit(1);
  }
  heartbeat();
  setInterval(tick, TICK_MS);
  maybePostWeekly();
  setInterval(maybePostWeekly, 15 * 60 * 1000); // re-check every 15 min

  // The downtime recovery is last so it can't hold up the rest of startup.
  try {
    await recoverFromDowntime(guild);
  } catch (e) {
    console.error('The welcome bot is operational, but a startup error occurred during downtime recovery which may prevent new members who joined during the downtime from being recognized, so please check manually for any recently missed joins:', e);
  }
});

// Discord posts a "X joined the server" system message.
// Returns null if join notifications are off, or if there's no system channel, or if the bot can't see it.
// Any of those cause the prompt to go out without a link.
async function findJoinMessageUrl(guild, member) {
  if (guild.systemChannelFlags.has(SystemChannelFlagsBitField.Flags.SuppressJoinNotifications)) return null;
  const sysChannel = guild.systemChannel;
  if (!sysChannel) return null;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    const messages = await sysChannel.messages.fetch({ limit: 5 }).catch(() => null);
    const joinMsg = messages?.find((m) => m.type === MessageType.UserJoin && m.author.id === member.id);
    if (joinMsg) return joinMsg.url;
  }
  return null;
}

// Everyone currently holding the Welcome Committee role. The fetch fills the member cache, so the
// role filter sees the whole server and not just whoever the bot happens to have seen recently.
async function committeeMembers(guild) {
  await guild.members.fetch();
  return guild.members.cache.filter((m) => m.roles.cache.has(ROLE_ID) && !m.user.bot);
}

function howLong(ms) {
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}
const howLongAgo = (ts) => `${howLong(Date.now() - ts)} ago`;

// Assigns the next greeter, posts the prompt, and records the welcome.
// This is used during live joins and downtime recovery.
async function announceJoin(channel, member, committee, { joinedAt, joinMsgUrl, catchUp = false }) {
  const available = rotationOrder(committee); // excludes snoozed members
  const catchupNote = `⏳ Missed while the bot was offline -- they joined ${howLongAgo(joinedAt)}.`;

  if (available.length === 0) {
    const reason = committee.size === 0
      ? 'No one holds the Welcome Committee role right now'
      : 'All Welcome Committee members are currently snoozed';
    const lines = [`👋 Welcome <@${member.id}>! (${reason} -- Someone please say hi.)`];
    if (catchUp) lines.push(catchupNote);
    if (joinMsgUrl) lines.push(`🔗 ${joinMsgUrl}`);
    data.welcomes[`nc-${member.id}-${Date.now()}`] = {
      newbieId: member.id, newbieName: member.user.username,
      joinedAt, greeterId: null, reachedOut: false, replied: false, noCommittee: true,
      ...(catchUp && { catchUp: true }),
    };
    saveData();
    await channel.send({ content: lines.join('\n'), allowedMentions: { users: [member.id] } }).catch(() => {});
    return;
  }

  const greeter = available[0];
  const lines = [
    `<@${greeter.id}>, you're up -- please say hello to DM <@${member.id}> along with the events calendar screenshot and a link to the welcome video (but remove the embed).`,
  ];
  if (catchUp) lines.push(catchupNote);
  if (joinMsgUrl) lines.push(`🔗 ${joinMsgUrl}`);
  lines.push(`_React with ${REACHED_OUT} once you've reached out, and ${REPLIED} if they reply to your DM. (The bot records their posts in the server's channels separately and automatically.)_`);

  const sent = await channel.send({
    content: lines.join('\n'),
    allowedMentions: { users: [member.id, greeter.id] },
  });
  data.rotation[greeter.id] = Date.now();
  data.welcomes[sent.id] = {
    newbieId: member.id, newbieName: member.user.username,
    joinedAt, greeterId: greeter.id, reachedOut: false, replied: false,
    ...(catchUp && { catchUp: true }),
  };
  saveData();
  for (const emoji of PREADD) await sent.react(emoji).catch(() => {});
}

// ---- Server join ----

const joinsInFlight = new Set();

client.on(Events.GuildMemberAdd, async (member) => {
  if (member.user.bot) return;
  const guild = member.guild;

  joinsInFlight.add(member.id);
  try {
    const channel = await guild.channels.fetch(CHANNEL_ID).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      console.error('ERROR: Could not identify the Welcome channel -- check CHANNEL_ID and permissions.');
      return;
    }

    const joinMsgUrl = await findJoinMessageUrl(guild, member);
    const committee = await committeeMembers(guild);
    // Discord's own join time so the downtime recovery can match this record to the member later.
    await announceJoin(channel, member, committee, {
      joinedAt: member.joinedTimestamp ?? Date.now(),
      joinMsgUrl,
    });
  } catch (e) {
    console.error('ERROR: The welcome-bot failed to post a message: ', e);
  } finally {
    joinsInFlight.delete(member.id);
  }
});

// ---- Downtime recovery ----

// A join counts as already handled if there's a record for that member near the same join time.
// Comparing times along with IDs means someone who left and rejoined correctly gets a fresh welcome 
// instead of being mistaken for their older record.
const SAME_JOIN_MS = 10 * 60 * 1000;
function alreadyRecorded(newbieId, joinedAt) {
  return Object.values(data.welcomes)
    .some((r) => r.newbieId === newbieId && Math.abs(r.joinedAt - joinedAt) < SAME_JOIN_MS);
}

// Maps user ID to the URL of their "joined the server" post.
// An empty map just means the downtime recovery prompts go out without their jump links.
async function recentJoinMessageUrls(guild, since) {
  const urls = new Map();
  if (guild.systemChannelFlags.has(SystemChannelFlagsBitField.Flags.SuppressJoinNotifications)) return urls;
  const sysChannel = guild.systemChannel;
  if (!sysChannel) return urls;

  let before;
  for (let page = 0; page < 5; page++) { // 5 x 100 messages is far more than a week of General
    const batch = await sysChannel.messages.fetch({ limit: 100, ...(before && { before }) }).catch(() => null);
    if (!batch?.size) break;
    for (const m of batch.values()) {
      if (m.type === MessageType.UserJoin && !urls.has(m.author.id)) urls.set(m.author.id, m.url);
    }
    const oldest = batch.last();
    if (oldest.createdTimestamp < since) break; // walked back past the window
    before = oldest.id;
  }
  return urls;
}

async function catchUpOnMissedJoins(guild, downtime = null) {
  const downMs = downtime ? downtime.to - downtime.from : 0;
  const notice = DOWNTIME_NOTICE_MINUTES && downMs >= DOWNTIME_NOTICE_MINUTES * 60000
    ? `🔌 Back online after about ${howLong(downMs)} offline, since <t:${Math.floor(downtime.from / 1000)}:f>.`
    : null;
  if (!CATCHUP_DAYS && !notice) return;

  const channel = await guild.channels.fetch(CHANNEL_ID).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    console.error('Downtime recovery skipped: Could not identify the Welcome channel -- check CHANNEL_ID and permissions.');
    return;
  }
  if (!CATCHUP_DAYS) {
    await channel.send({ content: notice, allowedMentions: { parse: [] } }).catch(() => {});
    return;
  }

  const since = Date.now() - CATCHUP_DAYS * 86400000;
  const committee = await committeeMembers(guild);
  let queue = [...guild.members.cache.values()]
    .filter((m) => !m.user.bot && !joinsInFlight.has(m.id)
      && m.joinedTimestamp >= since && !alreadyRecorded(m.id, m.joinedTimestamp))
    .sort((a, b) => a.joinedTimestamp - b.joinedTimestamp); // sorts oldest first, so the rotation advances in join order.

  if (queue.length === 0) {
    console.log(`Downtime recovery: Nothing missed in the last ${CATCHUP_DAYS} days.`);
    if (notice) {
      await channel.send({ content: `${notice} Downtime recovery: No missed joins to announce.`, allowedMentions: { parse: [] } }).catch(() => {});
    }
    return;
  }

  const total = queue.length;
  const held = queue.slice(0, Math.max(0, total - CATCHUP_MAX)).map((m) => m.user.username);
  queue = queue.slice(-CATCHUP_MAX);

  const header = [
    ...(notice ? [notice] : []),
    `🔄 **Downtime recovery** -- ${total} join${total === 1 ? '' : 's'} from the last ${CATCHUP_DAYS} days went unannounced while the bot was offline.` +
      (held.length ? ` Posting the ${queue.length} most recent:` : ''),
  ];
  if (held.length) {
    header.push(`_Held back for now (over the ${CATCHUP_MAX}-at-a-time limit; they come up on the next restart): ${held.join(', ')}._`);
  }
  await channel.send({ content: header.join('\n'), allowedMentions: { parse: [] } }).catch(() => {});

  const joinUrls = await recentJoinMessageUrls(guild, since);
  let posted = 0;
  for (const member of queue) {
    try {
      await announceJoin(channel, member, committee, {
        joinedAt: member.joinedTimestamp,
        joinMsgUrl: joinUrls.get(member.id) ?? null,
        catchUp: true,
      });
      posted++;
    } catch (e) {
      console.error(`Downtime recovery: Failed to announce ${member.user.username}:`, e);
    }
    await new Promise((resolve) => setTimeout(resolve, 1200)); // paced to stay clear of rate limits
  }
  console.log(`Downtime recovery: Announced ${posted} of ${total} missed join(s).`);
}

// ---- Emoji reactions ----
// Each mark records WHO clicked, not just that someone did. 
//   rec.greeterId is who the rotation assigned to welcome.
//   reachedOutBy is who said they welcomed (by checkmarking).
// The Welcome Committee role via carl-bot limits who's in the channel but there are other ways in, such as admins.
// The role doesn't limit the stats in terms of who has credit and is paired with whom.
// Credit goes to the first person to click. Every click is also kept, in order, so that if
// the credited person removes their mark (correcting a mis-click) then credit can pass to the next one.
// repliedConfirmedBy is whomever reported the newcomer's reply.

const MARKS = {
  [REACHED_OUT]: { flag: 'reachedOut', by: 'reachedOutBy',       at: 'reachedOutAt', clicks: 'reachedOutClicks' },
  [REPLIED]:     { flag: 'replied',    by: 'repliedConfirmedBy', at: 'repliedAt',    clicks: 'repliedClicks' },
};

// The introductions message notifies whomever hit ✅, not the originally assigned greeter.
// Returns null for a join that occurred while no one held the welcome committee role.
function currentGreeterId(rec) {
  if (rec.reachedOut && rec.reachedOutBy) return rec.reachedOutBy;
  return rec.greeterId ?? null;
}

// ---- Reaction arrival ----

client.on(Events.MessageReactionAdd, async (reaction, user) => {
  if (user.bot) return;
  if (reaction.partial) { try { await reaction.fetch(); } catch { return; } }

  const rec = data.welcomes[reaction.message.id];
  if (!rec) return;

  const mark = MARKS[normalizeEmoji(reaction.emoji?.name)];
  if (!mark) return;

  const clicks = (rec[mark.clicks] ??= []);
  if (clicks.some((c) => c.id === user.id)) return;
  const at = Date.now();
  clicks.push({ id: user.id, at });
  if (!rec[mark.flag]) {
    rec[mark.flag] = true;
    rec[mark.by] = user.id;
    rec[mark.at] = at;
  }
  saveData();
});

// ---- Reaction removal ----
// If the credited member takes their mark back, credit passes to the earliest click the bot saw that's
// still on the message. Failing that, to anyone still showing the mark (e.g. they clicked
// while the bot was offline, so there's no click order to go by). Elsewise, the mark is cleared,
// so a ✅ welcome goes back to awaiting a ✅ in /welcome pairs.
client.on(Events.MessageReactionRemove, async (reaction, user) => {
  if (user.bot) return;
  if (reaction.partial) { try { await reaction.fetch(); } catch { return; } }

  const rec = data.welcomes[reaction.message.id];
  if (!rec) return;

  const mark = MARKS[normalizeEmoji(reaction.emoji?.name)];
  if (!mark) return;

  const clicks = rec[mark.clicks] ?? [];
  const wasCredited = rec[mark.by] === user.id;
  if (!wasCredited && !clicks.some((c) => c.id === user.id)) return; // a click the bot never counted
  rec[mark.clicks] = clicks.filter((c) => c.id !== user.id);

  if (wasCredited) {
    // Who has this mark on the message right now, per Discord. If Discord can't be reached, the
    // bot's own click list is all there is to go on.
    const onMessage = await reaction.users.fetch().catch(() => null);
    if (onMessage) {
      rec[mark.clicks] = rec[mark.clicks].filter((c) => onMessage.has(c.id)); // drops removals missed while offline
      if (rec[mark.clicks].length === 0) {
        for (const u of onMessage.values()) {
          if (u.bot || u.id === user.id) continue;
          rec[mark.clicks].push({ id: u.id, at: Date.now() }); // their real click time is unknown
          break;
        }
      }
    }
    const next = rec[mark.clicks][0];
    if (next) {
      rec[mark.by] = next.id;
      rec[mark.at] = next.at;
    } else {
      rec[mark.flag] = false;
      delete rec[mark.by];
      delete rec[mark.at];
    }
  }
  saveData();
});

// ---- A newcomer posts in the server ----
// First post in 👋-introductions and first post in any other channel.
const POST_KINDS = {
  intro: { at: 'introPostedAt', mark: POSTED_INTRO,     announce: true,                 label: 'an intro post' },
  other: { at: 'otherPostedAt', mark: POSTED_ELSEWHERE, announce: ANNOUNCE_OTHER_POSTS, label: 'a non-intro post' },
};
const postPending = new Set(); // "kind:userId" -- guards against a double post if two messages arrive at once

function postKind(message) {
  const channelId = message.channelId;
  const parentId = message.channel?.parentId; // a thread's parent channel (or a channel's category)
  if (INTRO_ID && channelId === INTRO_ID) return 'intro';
  if (INTRO_ID && parentId === INTRO_ID) return null; // a thread off someone's intro counts as neither
  return 'other';
}

client.on(Events.MessageCreate, async (message) => {
  if (message.guildId !== GUILD_ID) return;
  if (message.author.bot || message.system) return; // system = e.g. their own "joined the server" message
  const kindName = postKind(message);
  if (!kindName) return;
  const kind = POST_KINDS[kindName];
  const pendingKey = `${kindName}:${message.author.id}`;
  if (postPending.has(pendingKey)) return;

  const cutoff = Date.now() - INTRO_DAYS * 86400000;
  const records = Object.entries(data.welcomes)
    .filter(([, r]) => r.newbieId === message.author.id && r.joinedAt >= cutoff)
    .sort((a, b) => b[1].joinedAt - a[1].joinedAt); // newest join first
  if (records.length === 0) return;                 // not a tracked newcomer
  if (records.some(([, r]) => r[kind.at])) return;  // already recorded (covers rejoins)

  const [promptId, rec] = records[0];
  if (!kind.announce) {
    rec[kind.at] = Date.now();
    saveData();
    return;
  }

  postPending.add(pendingKey);
  try {
    const channel = await client.channels.fetch(CHANNEL_ID).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      console.error('ERROR: Could not identify the Welcome channel -- check CHANNEL_ID and permissions.');
      return;
    }

    const greeterId = currentGreeterId(rec);
    const lead = greeterId ? `<@${greeterId}>, in case` : 'In case';
    // Discord renders message.url as "#channel > 🗨".
    const content =
      `${kind.mark} ${lead} you'd like to respond or react with an emoji, <@${rec.newbieId}> posted in ${message.url}`;
    const allowedMentions = { users: greeterId ? [greeterId] : [] };

    // Keys starting with "nc-" are joins that had no prompt message to reply to.
    const prompt = promptId.startsWith('nc-')
      ? null
      : await channel.messages.fetch(promptId).catch(() => null);
    if (prompt) await prompt.reply({ content, allowedMentions });
    else await channel.send({ content, allowedMentions });

    rec[kind.at] = Date.now();
    saveData();
  } catch (e) {
    console.error(`ERROR: The welcome-bot failed to announce ${kind.label}: `, e);
  } finally {
    postPending.delete(pendingKey);
  }
});

// ---- Slash commands ----
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'welcome') return;

  const sub = interaction.options.getSubcommand();

  // Slash commands are shown to everyone, but aside from stats commands, only only committee members can run them,
  // so non-members get a private error message.
  if (sub !== 'stats' && !isCommittee(interaction)) {
    await interaction.reply({
      content: `Sorry -- only <@&${ROLE_ID}> members can use that command. (\`/welcome stats\` is open to everyone.)`,
      allowedMentions: { parse: [] },
      ephemeral: true,
    });
    return;
  }

  if (['snooze', 'unsnooze', 'skiptoback', 'skiptofront'].includes(sub)) {
    const target = interaction.options.getMember('user');
    if (!target) {
      await interaction.reply({ content: 'Could not find that member.', ephemeral: true });
      return;
    }
    if (sub === 'snooze') {
      const until = interaction.options.getString('until');
      // null = no return date (indefinite vacation; also for welcomers who don't want to be in the rotation)
      if (until !== null) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) {
          await interaction.reply({ content: 'Date must be YYYY-MM-DD (e.g. 2026-07-20), or leave it blank for no return date.', ephemeral: true });
          return;
        }
        if (until <= new Date().toISOString().slice(0, 10)) {
          await interaction.reply({ content: 'Return date must be in the future, or leave it blank for no return date.', ephemeral: true });
          return;
        }
      }
      data.snoozed[target.id] = until ?? INDEFINITE;
      saveData();
      const howLong = until ? `until ${until}` : 'indefinitely, until someone runs `/welcome unsnooze`';
      await interaction.reply({ content: `💤 Snoozed ${target.displayName} from the rotation ${howLong}.` });
    } else if (sub === 'unsnooze') {
      if (!data.snoozed[target.id]) {
        await interaction.reply({ content: `${target.displayName} is not currently snoozed.`, ephemeral: true });
        return;
      }
      delete data.snoozed[target.id];
      saveData();
      await interaction.reply({ content: `${target.displayName} is back in the rotation.` });
    } else if (sub === 'skiptoback') {
      data.rotation[target.id] = Date.now();
      saveData();
      await interaction.reply({ content: `${target.displayName} moved to the back of the rotation (treated as just assigned).`, allowedMentions: { parse: [] } });
    } else if (sub === 'skiptofront') {
      delete data.rotation[target.id];
      saveData();
      await interaction.reply({ content: `${target.displayName} moved to the front of the rotation (treated as never assigned).`, allowedMentions: { parse: [] } });
    }
    return;
  }

  if (sub === 'rotation') {
    const guild = interaction.guild;
    await guild.members.fetch();
    const committee = guild.members.cache.filter((m) => m.roles.cache.has(ROLE_ID) && !m.user.bot);
    if (committee.size === 0) {
      await interaction.reply({ content: 'No one holds the Welcome Committee role right now.' });
      return;
    }
    const order = rotationOrder(committee);
    const snoozed = [...committee.values()].filter((m) => isSnoozed(m.id));
    const lines = [];
    if (order.length === 0) {
      lines.push('_(Everyone on the Welcome Committee is currently snoozed.)_');
    } else {
      lines.push(`🔜  Next up: **${order[0].displayName}**`);
      const rest = order.slice(1);
      lines.push(rest.length ? `Then: ${rest.map((m) => m.displayName).join(', ')}` : '_(Only one active person on the committee right now.)_');
    }
    if (snoozed.length) {
      lines.push('');
      const back = (id) => (data.snoozed[id] === INDEFINITE ? 'no return date' : `back ${data.snoozed[id]}`);
      lines.push('💤 Snoozed: ' + snoozed.map((m) => `${m.displayName} (${back(m.id)})`).join(', '));
    }
    await interaction.reply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
    return;
  }

  if (sub === 'whosup') {
    const guild = interaction.guild;
    await guild.members.fetch();
    const committee = guild.members.cache.filter((m) => m.roles.cache.has(ROLE_ID) && !m.user.bot);
    const order = rotationOrder(committee);
    if (order.length === 0) {
      await interaction.reply({ content: 'No one is currently active in the Welcome Committee rotation.' });
      return;
    }
    await interaction.reply({ content: `🔜 Next up: **${order[0].displayName}**`, allowedMentions: { parse: [] } });
    return;
  }

  if (sub === 'pairs') {
    const days = interaction.options.getInteger('days') ?? 30;
    const cutoff = Date.now() - days * 86400000;
    const title = `**Welcome pairings -- last ${days} day${days === 1 ? '' : 's'}**`;
    const records = Object.values(data.welcomes)
      .filter((r) => r.joinedAt >= cutoff)
      .sort((a, b) => b.joinedAt - a.joinedAt); // newest join first
    if (records.length === 0) {
      await interaction.reply({ content: `${title}\nNo joins recorded in that window.` });
      return;
    }

    const guild = interaction.guild;
    await guild.members.fetch();
    // Falls back to a silenced mention for anyone who has since left the server.
    const nameOf = (id) => guild.members.cache.get(id)?.displayName ?? `<@${id}>`;

    // Grouped by who clicked ✅ not necessarily who the rotation assigned.
    // Until someone clicks ✅ there's no one to group by, so the welcome is listed as pending
    // under the greeter the rotation assigned.
    const byGreeter = new Map();
    const pending = [];
    let anyLegacy = false;
    let anyHandover = false;
    for (const rec of records) {
      const id = rec.reachedOut ? currentGreeterId(rec) : null;
      if (!id) { pending.push(rec); continue; }
      if (!byGreeter.has(id)) byGreeter.set(id, []);
      byGreeter.get(id).push(rec);
    }

    const lines = [title];
    for (const [id, recs] of [...byGreeter.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const names = recs.map((rec) => {
        const marks = [];
        if (rec.replied) marks.push(REPLIED);
        if (rec.introPostedAt) marks.push(POSTED_INTRO);
        if (rec.otherPostedAt) marks.push(POSTED_ELSEWHERE);
        if (!rec.reachedOutBy) { marks.push('?'); anyLegacy = true; }
        else if (rec.greeterId && rec.reachedOutBy !== rec.greeterId) {
          marks.push(`(assigned to ${nameOf(rec.greeterId)})`);
          anyHandover = true;
        }
        return marks.length ? `${rec.newbieName} ${marks.join(' ')}` : rec.newbieName;
      });
      lines.push(`${REACHED_OUT} **${nameOf(id)}** (${recs.length}): ${names.join(', ')}`);
    }
    if (byGreeter.size === 0) lines.push(`_(Nobody has clicked ${REACHED_OUT} on a welcome in this window.)_`);
    if (pending.length) {
      lines.push('');
      lines.push(`⏳ **Awaiting a ${REACHED_OUT}:** ` + pending
        .map((rec) => `${rec.newbieName} (${rec.greeterId ? nameOf(rec.greeterId) : 'unassigned'})`)
        .join(', '));
    }

    // Legend line at the bottom of /welcome pairs:
    const legend = [`${REPLIED} replied by DM`];
    if (INTRO_ID) legend.push(`${POSTED_INTRO} posted an intro`);
    legend.push(`${POSTED_ELSEWHERE} posted in another channel`);
    if (anyHandover) legend.push('a name in parentheses is who the rotation had assigned');
    if (anyLegacy) legend.push('? = greeted before the bot recorded who clicked');
    lines.push('');
    lines.push(`_Grouped by who clicked ${REACHED_OUT}. ${legend.join(' · ')}._`);

    let content = lines.join('\n');
    if (content.length > 1900) content = `${content.slice(0, 1900)}\n… _(truncated -- try a shorter days window)_`;
    await interaction.reply({ content, allowedMentions: { parse: [] } });
    return;
  }

  if (sub === 'stats') {
    const days = interaction.options.getInteger('days') ?? 30;
    const title = `**Welcome stats -- last ${days} day${days === 1 ? '' : 's'}**`;
    await interaction.reply({ content: buildStatsText(days, title) });
    return;
  }

  if (sub === 'uptime') {
    await interaction.reply({ content: buildUptimeText() });
    return;
  }

  if (sub === 'deletemsg') {
    // Accepts a bare ID or a message link (https://discord.com/channels/<guild>/<channel>/<message>).
    const input = interaction.options.getString('message').trim();
    const link = input.match(/channels\/(\d+)\/(\d+)\/(\d+)/);
    const messageId = link ? link[3] : input;
    if (!/^\d{17,20}$/.test(messageId)) {
      await interaction.reply({ content: "That doesn't look like a message ID or message link.", ephemeral: true });
      return;
    }
    if (link && link[1] !== GUILD_ID) {
      await interaction.reply({ content: 'That message link is from a different server.', ephemeral: true });
      return;
    }

    // Discord requires every command to get a response, so the bot acknowledges it privately now,
    // and on success removes that acknowledgement -- leaving nothing behind but the deletion itself.
    await interaction.deferReply({ ephemeral: true });

    // Where to look: the channel given (or the one in the link), else this channel, then the welcome channel.
    const chosen = interaction.options.getChannel('channel')?.id ?? (link ? link[2] : null);
    const channelIds = chosen ? [chosen] : [...new Set([interaction.channelId, CHANNEL_ID])];
    let message = null;
    for (const id of channelIds) {
      const channel = await client.channels.fetch(id).catch(() => null);
      if (!channel?.isTextBased() || channel.guildId !== GUILD_ID) continue;
      message = await channel.messages.fetch(messageId).catch(() => null);
      if (message) break;
    }

    if (!message) {
      await interaction.editReply(chosen
        ? 'Could not find that message in that channel.'
        : 'Could not find that message here or in the welcome channel. Try again with the `channel` option, or paste the message link instead.');
      return;
    }
    if (message.author.id !== client.user.id) {
      await interaction.editReply("That message wasn't posted by the bot, so it can't be deleted with this command.");
      return;
    }

    try {
      await message.delete();
    } catch (e) {
      console.error('ERROR: Could not delete message:', e);
      await interaction.editReply('Discord refused to delete that message -- check the bot\'s permissions in that channel.');
      return;
    }
    // A deleted welcome prompt keeps its record, so the join still counts in stats and /welcome pairs.
    await interaction.deleteReply().catch(() => {});
    return;
  }
});

// ---- Weekly summary ----
async function maybePostWeekly() {
  const now = new Date();
  if (now.getDay() !== WEEKLY_DAY || now.getHours() < WEEKLY_HOUR) return;
  const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  if (data.lastWeekly === todayKey) return; // already posted today

  const channel = await client.channels.fetch(CHANNEL_ID).catch(() => null);
  if (!channel || !channel.isTextBased()) return;
  await channel.send(buildStatsText(7, '📅  **Weekly welcome summary -- last 7 days**')).catch(() => {});
  data.lastWeekly = todayKey;
  saveData();
}

// ---- Uptime ----
// Once a minute, while connected, the bot stretches the current session's end to now, in memory.
// The log is written to disk every 3 minutes, whenever a session starts or ends, and on a clean
// shutdown, so a crash, power cut or Windows restart loses at most the last 3 minutes of uptime.
// (A Windows restart counts: the shutdown save below doesn't happen when Windows signs out or shuts down.)
// A session ends when the connection drops, or when a check comes much later than scheduled (the
// host slept), so downtime isn't counted as uptime.
const TICK_MS = 60 * 1000;
const SAVE_MS = 3 * 60 * 1000;
const YEAR_MS = 365.25 * 86400000;
let currentSession = null;
// When the latest outage began: the end of the last session before it. It starts as the end of the
// previous run, and is cleared once the downtime recovery has run.
let outageStart = uptime.sessions.at(-1)?.[1] ?? null;

// Connected by Discord's own account: the gateway is up and has acknowledged a heartbeat (sent about
// every 41 seconds) within the last 2 minutes. client.isReady() can't be used, since it stays true
// through disconnects. The heartbeat check also catches a connection that died while the host slept,
// which reads as up until discord.js notices. A lastPingTimestamp of -1 means just started, no heartbeat yet.
function isConnected() {
  const shard = client.ws.shards.first();
  if (shard?.status !== Status.Ready) return false;
  return shard.lastPingTimestamp === -1 || Date.now() - shard.lastPingTimestamp < 2 * 60 * 1000;
}

function heartbeat() {
  const now = Date.now();
  if (currentSession && now - currentSession[1] <= 3 * TICK_MS && isConnected()) {
    currentSession[1] = now;
    if (now - uptimeSavedAt >= SAVE_MS) saveUptime();
    return;
  }
  if (currentSession) {
    outageStart ??= currentSession[1];
    currentSession = null;
    saveUptime();
  }
  if (isConnected()) {
    currentSession = [now, now];
    uptime.sessions.push(currentSession);
    uptime.trackingSince ??= now;
    // Only All Time reports further back than a year, and it needs just the total, so older
    // sessions are dropped and their uptime added to it.
    const cutoff = now - YEAR_MS - 86400000;
    for (const [s, e] of uptime.sessions) if (e < cutoff) uptime.droppedUpMs += e - s;
    uptime.sessions = uptime.sessions.filter(([, end]) => end >= cutoff);
    saveUptime();
  }
}

// Once back up after an outage, the bot catches up on joins missed in the meantime and says how long
// it was down. (At startup, ClientReady does this itself.)
function tick() {
  heartbeat();
  if (outageStart !== null && currentSession) {
    console.log(`${new Date().toLocaleString()}: Lost the connection to Discord and got it back (down for up to ${howLong(currentSession[0] - outageStart)}).`);
    recoverFromDowntime(client.guilds.cache.get(GUILD_ID)).catch((e) => {
      console.error('ERROR: Downtime recovery failed after a reconnect, so please check manually for any recently missed joins:', e);
    });
  }
}

async function recoverFromDowntime(guild) {
  const downtime = outageStart !== null && currentSession ? { from: outageStart, to: currentSession[0] } : null;
  outageStart = null;
  await catchUpOnMissedJoins(guild, downtime);
}

// A clean shutdown (Ctrl+C, or closing the console window) records when it stopped, so the log
// doesn't lose the time since the last 3-minute save.
for (const signal of ['SIGINT', 'SIGHUP', 'SIGBREAK', 'SIGTERM']) {
  process.on(signal, () => {
    heartbeat();
    saveUptime();
    process.exit(0);
  });
}

// Percent of the time from `from` to `now` that the bot was up. Time before tracking began
// isn't counted either way, so the span is clipped to start there.
function uptimePercent(from, now) {
  const start = Math.max(from, uptime.trackingSince ?? now);
  if (start >= now) return 100;
  // Dropped sessions all ended over a year ago, so only a span reaching back to the start of
  // tracking includes them.
  let up = from <= uptime.trackingSince ? uptime.droppedUpMs : 0;
  for (const [s, e] of uptime.sessions) up += Math.max(0, Math.min(e, now) - Math.max(s, start));
  return Math.min(100, (up / (now - start)) * 100);
}

function buildUptimeText() {
  heartbeat(); // counts the stretch since the last beat, since the bot is plainly up right now
  const now = Date.now();
  const nowDate = new Date();
  const yearStart = new Date(nowDate.getFullYear(), 0, 1).getTime(); // 12:00 AM on Jan 1, host's local time.
  // Rounded down so a sliver of downtime never shows as 100%.
  const pct = (from) => `${Math.floor(uptimePercent(from, now) * 10) / 10}%`;
  const lines = [
    '**Welcome Bot Uptime**',
    `Today: ${pct(now - 86400000)}`,
    `Week: ${pct(now - 7 * 86400000)}`,
    `Year: ${pct(now - YEAR_MS)}`,
    `${nowDate.getFullYear()}: ${pct(yearStart)}`,
    `All Time: ${pct(uptime.trackingSince ?? now)}`,
  ];
  // All Time is measured from here, as are the other spans until tracking has run a full year.
  if (uptime.trackingSince !== null) {
    lines.push(`_(Tracking began <t:${Math.floor(uptime.trackingSince / 1000)}:D>.)_`);
  }
  return lines.join('\n');
}

// ---- One copy at a time ----
// A second copy would welcome every newcomer again, post the weekly summary again, and overwrite
// the first copy's data files with its own. So before logging in, each copy claims LOCK_PORT on
// this computer. Only one process can hold a port, and the OS frees it the moment that process
// ends, even after a crash or power cut, so there's never a stale lock to clear by hand.
// Nothing ever connects to the port. It's only held.
const lock = net.createServer();
lock.on('error', (e) => {
  if (lock.listening) return; // the port is already ours, so this is not about startup
  if (e.code === 'EADDRINUSE') {
    console.error(
      'ERROR: The welcome-bot is already running on this computer, so this copy is quitting.\n'
      + '  If you can\'t find it, it may have been started by Task Scheduler, which runs it hidden.\n'
      + `  (Or another program is using port ${LOCK_PORT}. If so, set LOCK_PORT in .env to a different port.)`,
    );
    process.exit(1);
  }
  // Anything else means the check itself failed, not that another copy is running. Better to run
  // unchecked than to keep the bot offline over it.
  console.error('WARNING: Could not check whether another copy of the bot is running. Starting anyway:', e);
  client.login(TOKEN);
});
lock.listen(LOCK_PORT, '127.0.0.1', () => client.login(TOKEN));
lock.unref(); // holding the port shouldn't keep the process alive by itself
