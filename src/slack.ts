import { App, type SlashCommand, type webApi } from "@slack/bolt";
import type { KnownBlock } from "@slack/types";
import { createHandler, VercelReceiver } from "@vercel/slack-bolt";
import {
  addHistory,
  archiveLogPath,
  csvField,
  getArchivedLinks,
  getSlugHistory,
  listAllHistory,
  listClicks,
  parseCsv,
  readText,
  type HistoryEntry,
} from "./blob.ts";
import { deleteLink, getAllLinks, getLink, isValidSlug, setLink } from "./links.ts";
import { incrementMetric } from "./metrics.ts";
import isStaffMember from "./StaffMembers.ts";

type SlackResult = { text?: string; blocks?: KnownBlock[]; response_type?: string };

let handler: ((req: Request) => Promise<Response>) | null | undefined;

export function slackHandler(req: Request) {
  handler ??= createSlackHandler();
  if (!handler) return new Response("Slack is not configured", { status: 503 });
  return handler(req);
}

function createSlackHandler() {
  if (!process.env.SLACK_BOT_TOKEN || !process.env.SLACK_SIGNING_SECRET) {
    console.warn("Slack bot token or signing secret not configured!");
    return null;
  }

  const receiver = new VercelReceiver();
  const app = new App({
    token: process.env.SLACK_BOT_TOKEN,
    signingSecret: process.env.SLACK_SIGNING_SECRET,
    receiver,
    deferInitialization: true,
  });

  app.command("/hack.af", async ({ command, ack, respond, client }) => {
    await ack();
    await runCommand(command, client, respond);
  });

  return createHandler(app, receiver);
}

const requestedBy = (userId: string): KnownBlock => ({
  type: "context",
  elements: [{ type: "mrkdwn", text: `Request made by <@${userId}>` }],
});

const section = (text: string): KnownBlock => ({
  type: "section",
  text: { type: "mrkdwn", text },
});

async function runCommand(
  command: SlashCommand,
  client: webApi.WebClient,
  respond: (message: any) => Promise<unknown>,
) {
  const args = command.text.split(" ");
  const originalCommand = `${command.command} ${command.text}`;
  const isStaff = isStaffMember(command.user_id);

  async function changeSlug(slug: string, newDestination: string): Promise<SlackResult> {
    newDestination = newDestination.replace(/^[*_`]+|[*_`]+$/g, "");
    if (!isValidSlug(slug)) throw new Error("That slug is too long");

    const existing = await getLink(slug);
    await setLink(slug, existing ? { ...existing, d: newDestination } : { d: newDestination });

    if (existing) {
      await addHistory(slug, newDestination, "Updated", "", command.user_id);
      const text = `Updated! Now hack.club/${slug} is switched from ${decodeURIComponent(existing.d)} to ${newDestination}.`;
      return { text, blocks: [section(text), requestedBy(command.user_id)] };
    }

    await addHistory(slug, newDestination, "Created", "", command.user_id);
    const text = `Created! Now hack.club/${slug} goes to ${newDestination}.`;
    return { text, blocks: [section(text), requestedBy(command.user_id)] };
  }

  async function searchSlug(searchTerm: string): Promise<SlackResult> {
    if (!searchTerm) {
      return { text: "No slug provided. Please provide a slug to search for." };
    }

    const isURL = searchTerm.startsWith("http://") || searchTerm.startsWith("https://");
    const term = isURL ? encodeURIComponent(searchTerm) : searchTerm;
    const similarityThreshold = 0.3;
    const needle = term.toLowerCase();

    const matches = [...(await getAllLinks())]
      .map(([slug, link]) => {
        const fields = isURL ? [link.d] : [slug, link.d];
        if (!fields.some((field) => field.toLowerCase().includes(needle))) return null;
        const score = Math.max(...fields.map((field) => similarity(field, term)));
        return score > similarityThreshold ? { slug, destination: link.d, score } : null;
      })
      .filter((match) => match !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 48);

    if (matches.length === 0) {
      return { text: `No matches found for ${isURL ? decodeURIComponent(term) : searchTerm}.` };
    }

    const blocks: KnownBlock[] = matches.map((match) => ({
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Slug:* ${match.slug}` },
        {
          type: "mrkdwn",
          text: `*Destination:* <${decodeURIComponent(match.destination)}|${decodeURIComponent(match.destination)}>`,
        },
      ],
    }));
    blocks.push(requestedBy(command.user_id));
    return { blocks };
  }

  async function shortenUrl(url: string): Promise<SlackResult> {
    let slug: string;
    do {
      slug = Math.random().toString(36).substring(7);
    } while (await getLink(slug));

    await setLink(slug, { d: encodeURIComponent(url) });

    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?data=https://hack.club/${slug}`;
    let msg = `Your short URL: https://hack.club/${slug} -> ${url}`;
    let blockMsg = `Your short URL: *<https://hack.club/${slug}|hack.club/${slug}>* -> ${url}`;

    if (isStaff) {
      const tip =
        "\nTo change the destination URL, use `/hack.af set [slug] [new destination URL]`.";
      msg += tip;
      blockMsg += tip;
    }

    return {
      text: msg,
      blocks: [
        section(blockMsg),
        {
          type: "image",
          title: { type: "plain_text", text: "QR Code" },
          image_url: qrUrl,
          alt_text: "QR Code for your URL",
        },
        requestedBy(command.user_id),
      ],
    };
  }

  async function deleteSlug(slug: string): Promise<SlackResult> {
    if (!(await getLink(slug))) return { text: `Slug ${slug} not found.` };
    await deleteLink(slug);
    const text = `URL for slug ${slug} has been successfully deleted.`;
    return { text, blocks: [section(text), requestedBy(command.user_id)] };
  }

  async function showHelp(commandName: string): Promise<SlackResult> {
    const text =
      commandName && commandName in commands
        ? generateHelpText(commandName)
        : Object.keys(commands).map(generateHelpText).join("\n\n");
    return { text: "Hack.af help", blocks: [section(text), requestedBy(command.user_id)] };
  }

  function generateHelpText(commandName: string) {
    const { usage, helpEntry, parameters, staffRequired } = commands[commandName]!;
    let helpText = `\`${usage}\``;
    if (staffRequired) helpText += `: (*Admin only*)`;
    helpText += ` ${helpEntry}`;
    if (parameters) helpText += `\n*Parameters*: ${parameters}`;
    return helpText;
  }

  interface CommandEntry {
    run: (...args: string[]) => Promise<SlackResult>;
    arguments: number[];
    staffRequired: boolean;
    helpEntry: string;
    usage: string;
    parameters?: string;
  }

  const commands: Record<string, CommandEntry> = {
    set: {
      run: changeSlug,
      arguments: [2],
      staffRequired: true,
      helpEntry: "Shorten a URL to a custom slug.",
      usage: "/hack.af set [slug-name] [destination-url]",
      parameters:
        "[slug-name]: The custom slug you want to use.\n[destination-url]: The URL you want to shorten.",
    },
    search: {
      run: searchSlug,
      arguments: [1],
      staffRequired: false,
      helpEntry: "Search for a particular slug in the database.",
      usage: "/hack.af search [slug-name]",
      parameters: "[slug-name]: The slug you want to search for.",
    },
    shorten: {
      run: shortenUrl,
      arguments: [1],
      staffRequired: false,
      helpEntry: "Shorten any URL to a random hack.club link.",
      usage: "/hack.af shorten [url]",
      parameters: "[url]: The URL you want to shorten.",
    },
    delete: {
      run: deleteSlug,
      arguments: [1],
      staffRequired: true,
      helpEntry: "Delete a slug from the database.",
      usage: "/hack.af delete [slug-name]",
      parameters: "[slug-name]: The slug you want to delete.",
    },
    help: {
      run: showHelp,
      arguments: [0, 1],
      staffRequired: false,
      helpEntry: "Show help documentation.",
      usage: "/hack.af help",
    },
    metrics: {
      run: getMetrics,
      arguments: [1],
      staffRequired: true,
      helpEntry: "Retrieve and display metrics for a specific slug.",
      usage: "/hack.af metrics [slug-name]",
      parameters: "[slug-name]: The slug you want to retrieve metrics for.",
    },
    history: {
      run: getHistory,
      arguments: [1],
      staffRequired: true,
      helpEntry: "Retrieve history of slugs over time.",
      usage: "/hack.af history [slug-name]",
      parameters: "[slug-name]: The slug you want to retrieve history of.",
    },
    note: {
      run: updateNotes,
      arguments: [-1],
      staffRequired: true,
      helpEntry: "Add or update notes to a slug.",
      usage: "/hack.af note [slug-name] [note-content]",
      parameters:
        "[slug-name]: The slug you want to add/update a note for.\n[note-content]: The content of the note.",
    },
    audit: {
      run: auditChanges,
      arguments: [2],
      staffRequired: true,
      helpEntry: "List all changes to slugs within a given time period.",
      usage: "/hack.af audit [YYYY-MM-DD] [YYYY-MM-DD]",
      parameters:
        "[YYYY-MM-DD]: The start date for the audit search.\n[YYYY-MM-DD]: The end date for the audit search.",
    },
    geolocation: {
      run: (slug) => getGeolocation(slug, command.user_id, client),
      arguments: [1],
      staffRequired: true,
      helpEntry: "Retrieve IP addresses for a specific slug.",
      usage: "/hack.af geolocation [slug-name]",
      parameters: "[slug-name]: The slug you want to retrieve IP addresses for.",
    },
  };

  const commandName = args[0] || "help";
  const commandEntry = commands[commandName] ?? commands.help!;

  if (commandEntry.staffRequired && !isStaff) {
    return respond({
      text: `Sorry, only staff can use this command. \`${originalCommand}\``,
      response_type: "ephemeral",
    });
  }

  const acceptsVariableArguments = commandEntry.arguments.includes(-1);
  if (!acceptsVariableArguments && !commandEntry.arguments.includes(args.length - 1)) {
    return respond({
      text: `The command accepts ${commandEntry.arguments.join(", ")} arguments, but you supplied ${args.length - 1}. Please check your formatting. \`${originalCommand}\``,
      response_type: "ephemeral",
    });
  }

  try {
    incrementMetric(`botcommands.${args[0]}.attempt`, 1);

    const result = acceptsVariableArguments
      ? await commandEntry.run(...args.slice(1))
      : await commandEntry.run(...args.slice(1, commandEntry.arguments[0]! + 1));

    const blocks = result.blocks ?? (result.text ? [section(result.text)] : []);
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `\`${originalCommand}\`` }],
    });
    await respond({ ...result, blocks, response_type: "ephemeral" });

    incrementMetric(`botcommands.${args[0]}.success`, 1);
  } catch (error: unknown) {
    incrementMetric(`botcommands.${args[0]}.error`, 1);
    console.error(error);
    await respond({
      text: `There was an error processing your request: ${error instanceof Error ? error.message : "Unknown error"}. \`${originalCommand}\``,
      response_type: "ephemeral",
    });
  }
}

function trigrams(text: string) {
  const result = new Set<string>();
  for (const word of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue;
    const padded = `  ${word} `;
    for (let i = 0; i < padded.length - 2; i++) result.add(padded.slice(i, i + 3));
  }
  return result;
}

// same scoring as pg_trgm's similarity(), which the old search query used
function similarity(a: string, b: string) {
  const left = trigrams(a);
  const right = trigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const trigram of left) if (right.has(trigram)) shared++;
  return shared / (left.size + right.size - shared);
}

async function auditChanges(date1: string, date2: string, limit = "50"): Promise<SlackResult> {
  const parsedLimit = Number.parseInt(limit, 10);
  const effectiveLimit =
    Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 45) : 45;

  const startDate = new Date(date1);
  const endDate = new Date(date2);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return {
      text: "There was an error with the dates. Please use the format YYYY-MM-DD for both dates.",
    };
  }
  endDate.setUTCHours(23, 59, 59, 999);

  const changes = (await listAllHistory())
    .filter((ref) => ref.changedAt >= startDate && ref.changedAt <= endDate)
    .sort((a, b) => b.changedAt.getTime() - a.changedAt.getTime());

  if (changes.length === 0) return { text: `No changes found between ${date1} and ${date2}.` };

  let responseText = `Changes from ${date1} to ${date2}:`;
  if (changes.length > effectiveLimit) {
    responseText += ` Only the latest ${effectiveLimit} of ${changes.length} changes are shown.`;
  }

  const blocks: KnownBlock[] = changes.slice(0, effectiveLimit).map((ref) => ({
    type: "section",
    fields: [
      {
        type: "mrkdwn",
        text: `*Slug:* ${/^https?:\/\//.test(ref.slug) ? ref.slug : `hack.club/${ref.slug}`}`,
      },
      { type: "mrkdwn", text: `*Action:* ${ref.action}` },
      { type: "mrkdwn", text: `*Changed By:* ${ref.changedBy}` },
      { type: "mrkdwn", text: `*Date:* ${ref.changedAt.toISOString()}` },
    ],
  }));

  return { text: responseText, blocks: [section(responseText), ...blocks] };
}

async function getGeolocation(
  slug: string,
  userId: string,
  client: webApi.WebClient,
): Promise<SlackResult> {
  if (!slug) return { text: "Please provide a slug to retrieve geolocation data." };

  const [clicks, archive] = await Promise.all([listClicks(slug), readText(archiveLogPath(slug))]);
  const archived = archive ? parseCsv(archive).slice(1) : [];

  if (clicks.length === 0 && archived.length === 0) {
    return { text: `No geolocation data found for slug ${slug}.` };
  }

  let csvData = "timestamp,ip\n";
  for (const click of clicks) csvData += `${click.timestamp.toISOString()},${csvField(click.ip)}\n`;
  for (const [timestamp, ip] of archived) csvData += `${csvField(timestamp)},${csvField(ip)}\n`;

  const dm = await client.conversations.open({ users: userId });
  if (!dm.ok || !dm.channel?.id) {
    console.error("Error opening DM:", dm);
    return { text: "Failed to open a direct message with the user." };
  }

  await client.filesUploadV2({
    channel_id: dm.channel.id,
    content: csvData,
    filename: `${slug}_visitor_IPs_Timestamp.csv`,
  });

  await addHistory(slug, "Geolocation data retrieved", "Used", "", userId);
  return { text: `The geolocation data for slug ${slug} has been sent to your direct messages.` };
}

async function getMetrics(slug: string): Promise<SlackResult> {
  const [clicks, archived] = await Promise.all([
    listClicks(slug),
    getArchivedLinks().then((links) => links.get(slug)),
  ]);

  const total = clicks.length + (archived?.clicks ?? 0);
  if (total === 0) {
    return { text: `No metrics found for slug ${slug}.` };
  }

  const lastClick = clicks[0]?.timestamp.toISOString() ?? archived?.lastClick ?? "N/A";
  return {
    text: `Metrics for slug ${slug}:`,
    blocks: [section(`*Slug:* ${slug}\n*Clicks:* ${total}\n*Last click:* ${lastClick}`)],
  };
}

function formatHistory(history: HistoryEntry[], note: string): SlackResult {
  return {
    blocks: history.slice(0, 45).map((record) => ({
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Version:* ${record.version}` },
        { type: "mrkdwn", text: `*New URL:* ${decodeURIComponent(record.new_url)}` },
        { type: "mrkdwn", text: `*Changed By:* ${record.changed_by}` },
        { type: "mrkdwn", text: `*Changed At:* ${new Date(record.changed_at).toLocaleString()}` },
        { type: "mrkdwn", text: `*Action Type:* ${record.action_type}` },
        { type: "mrkdwn", text: `*Note:* ${note}` },
      ],
    })),
  };
}

async function getHistory(slug: string): Promise<SlackResult> {
  const [history, link] = await Promise.all([getSlugHistory(slug), getLink(slug)]);
  if (history.length === 0) return { text: `No history found for slug: ${slug}` };
  return formatHistory(history, link?.n ?? "");
}

async function updateNotes(...args: string[]): Promise<SlackResult> {
  const slug = args[0] ?? "";
  const note = args.slice(1).join(" ");

  const link = await getLink(slug);
  if (!link) return { text: "Slug not found" };

  await setLink(slug, { ...link, n: note });
  return { text: `Note updated successfully \n New Note for ${slug} is ${note}` };
}
