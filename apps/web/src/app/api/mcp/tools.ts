import { GET as getAccount } from "@/app/api/v1/account/route";
import { GET as searchCities } from "@/app/api/v1/cities/route";
import { GET as discoverPlaybooks } from "@/app/api/v1/discover/playbooks/route";
import { GET as searchPlaces } from "@/app/api/v1/geocode/route";
import { PATCH as movePlaybookCover, PUT as setPlaybookCover } from "@/app/api/v1/playbooks/[playbookId]/cover/route";
import { GET as getPlaybook, PATCH as patchPlaybook } from "@/app/api/v1/playbooks/[playbookId]/route";
import { GET as listPlaybooks, POST as createPlaybook } from "@/app/api/v1/playbooks/route";
import { PATCH as patchStop } from "@/app/api/v1/trips/[tripId]/activities/[activityId]/route";
import { POST as addStop } from "@/app/api/v1/trips/[tripId]/activities/route";
import { PATCH as moveTripCover, PUT as setTripCover } from "@/app/api/v1/trips/[tripId]/cover/route";
import { POST as addDay } from "@/app/api/v1/trips/[tripId]/days/route";
import { POST as undoTripChange } from "@/app/api/v1/trips/[tripId]/history/undo/route";
import { GET as getPage, PATCH as patchPage } from "@/app/api/v1/trips/[tripId]/pages/[pageId]/route";
import { GET as listPages, POST as createPage } from "@/app/api/v1/trips/[tripId]/pages/route";
import { POST as applyPlaybook } from "@/app/api/v1/trips/[tripId]/playbook-applications/route";
import { GET as getTrip, PATCH as patchTrip } from "@/app/api/v1/trips/[tripId]/route";
import { GET as listTrips, POST as createTrip } from "@/app/api/v1/trips/route";
import { withUrl } from "@/server/mcp/publishUrl";
import type { McpTool } from "@/server/mcp/tools";
import { mcpToolScopes } from "@/server/mcp/toolScopes";

// **The connector's tools: each one row naming the v1 handler it adapts**
// (ADR-083 §8, M55 D2 and D4). A tool owns its name, its words for a model and
// its hints. Everything else (the scope, the role gate, the schema, the errors,
// the rate limit) is the declared handler's, so a tool can do exactly what a
// token with the same scopes can, through the same code.
// `server/mcp/conformance.test.ts` holds every row to that.
//
// It sits beside the route, not in `server/mcp/`, because it imports v1 route
// modules, and `server/**` never imports `app/**` (`pnpm arch`).
//
// **No deletes** (D4, D7): no tool calls a DELETE route. Some writes still replace
// what was there (days, a cover, a page, a trip's name or a stop's details), and
// say so with `destructiveHint`; `undo_trip_change` is the way back from any trip change.

const PLAYBOOK =
  "A Playbook is a public day plan in Caesura's Discover library (or a private one of yours until it is published): " +
  "one or more days, each an ordered list of stops. Reads return stops flat, with a 0-based `dayIndex` on each; " +
  "writes take them grouped as `days[].stops[]`.";

const READ = { readOnlyHint: true, openWorldHint: false } as const;

const COVER_URL =
  "Give the address of an image on the open web (the image file itself, not a page that shows it), " +
  "its alt text, and who to credit. Caesura fetches it before keeping it, and refuses anything but an https " +
  "address on the default port answering with a JPEG, PNG, WebP, GIF or AVIF file of at most 10 MB; SVG is refused.";

// Setting replaces the cover there was, and Caesura fetches the image from its host.
const SET_COVER = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;
// Moving changes the framing only, and the old framing is one more call away.
const MOVE_COVER = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const POSITION = "`position` frames the photo vertically: 0 shows its top edge, 100 its bottom, 50 its centre.";

export const TOOLS: readonly McpTool[] = [
  {
    name: "whoami",
    title: "Who am I",
    description: "Read /agents.md first: it is how to act on Caesura. Shows which Caesura account this connection acts as: its user id, plan and entitlements.",
    handler: getAccount,
    path: "/api/v1/account",
    annotations: READ,
  },
  {
    name: "search_places",
    title: "Search places",
    description:
      "Search for a real place by name and get up to five locations, each ready to use as a stop's `location`. " +
      "Each carries `nameMatch`: `mismatch` means its name is a different place's than you searched for, so do not use it; `not-comparable` means the name cannot be checked (a local-script name), which is not a mismatch. " +
      "Each call spends the account's daily place-search allowance, so search once per place.",
    handler: searchPlaces,
    path: "/api/v1/geocode",
    // It asks the outside geocoder, whose answers are not ours.
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "search_library_cities",
    title: "Search library cities",
    description:
      "Find city names in the published Playbook library by prefix, with how many published days touch each. " +
      "Use the exact spelling it returns as `city` in list_discover_playbooks.",
    handler: searchCities,
    path: "/api/v1/cities",
    annotations: READ,
  },
  {
    name: "list_discover_playbooks",
    title: "List Discover Playbooks",
    description: `List published Playbooks from everyone, filtered by city, country, length or rating. ${PLAYBOOK}`,
    handler: discoverPlaybooks,
    path: "/api/v1/discover/playbooks",
    annotations: READ,
  },
  {
    name: "list_my_playbooks",
    title: "List my Playbooks",
    description:
      "List the Playbooks this account has made or kept, newest first, optionally only public or private ones. " +
      "`q` keeps those whose name or a city contains the text; `view` = `summary` leaves out the stops " +
      `(id, name, visibility, day count, cities, version, url). ${PLAYBOOK}`,
    handler: listPlaybooks,
    path: "/api/v1/playbooks",
    answer: withUrl,
    annotations: READ,
  },
  {
    name: "get_playbook",
    title: "Get a Playbook",
    description: `Read one Playbook (yours, or anyone's published one) with every day and stop in order. ${PLAYBOOK}`,
    handler: getPlaybook,
    path: "/api/v1/playbooks/{playbookId}",
    answer: withUrl,
    annotations: READ,
  },
  {
    name: "create_playbook",
    title: "Create a Playbook",
    description:
      `Create a private Playbook, written inline as days of stops, or kept from days of one of your trips. ${PLAYBOOK} ` +
      "It starts private: call publish_playbook to put it in Discover. Calling again with the same input " +
      "within a day returns the Playbook already made rather than a second one. " +
      "Smallest body: " +
      '{"name":"A day in Lisbon","days":[{"stops":[{"title":"Belém Tower","location":{"name":"Belém Tower","city":"Lisbon","countryCode":"PT"}}]}]}. ' +
      "Take each `location` from search_places; a stop needs only a title, and may leave out the rest.",
    handler: createPlaybook,
    path: "/api/v1/playbooks",
    answer: withUrl,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "update_playbook",
    title: "Update a Playbook",
    description:
      `Change one of your Playbooks: its name, its summary (null clears it), or all of its days at once. ${PLAYBOOK} ` +
      "Send at least one of name, summary or days, and always the `expectedVersion` you last read; a stale " +
      "version is refused, so read the Playbook again and resend. Days replace every existing day and stop, " +
      "and only while the Playbook is private: to change a published one, unpublish it, update it, and publish it again.",
    handler: patchPlaybook,
    path: "/api/v1/playbooks/{playbookId}",
    offers: ["name", "summary", "days", "expectedVersion"],
    answer: withUrl,
    // Days replace what was there, as setting a cover or a page does.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "publish_playbook",
    title: "Publish a Playbook",
    description:
      "Publish one of your Playbooks to Discover, where anyone can find, read and review it. " +
      "Answers the Playbook and its public `url`.",
    handler: patchPlaybook,
    path: "/api/v1/playbooks/{playbookId}",
    offers: [],
    fixed: { visibility: "public" },
    answer: withUrl,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "unpublish_playbook",
    title: "Unpublish a Playbook",
    description: "Take one of your published Playbooks out of Discover; it stays yours, private.",
    handler: patchPlaybook,
    path: "/api/v1/playbooks/{playbookId}",
    offers: [],
    fixed: { visibility: "private" },
    answer: withUrl,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "set_playbook_cover",
    title: "Set a Playbook's cover photo",
    description: `Set the cover photo of one of your Playbooks, replacing any it had. ${COVER_URL} ${POSITION}`,
    handler: setPlaybookCover,
    path: "/api/v1/playbooks/{playbookId}/cover",
    annotations: SET_COVER,
  },
  {
    name: "move_playbook_cover",
    title: "Reposition a Playbook's cover photo",
    description: `Move where the cover photo of one of your Playbooks is framed, without changing the photo. ${POSITION}`,
    handler: movePlaybookCover,
    path: "/api/v1/playbooks/{playbookId}/cover",
    annotations: MOVE_COVER,
  },
  {
    name: "list_trips",
    title: "List my trips",
    description: "List the trips this account owns or is a member of, optionally only those under way today.",
    handler: listTrips,
    path: "/api/v1/trips",
    annotations: READ,
  },
  {
    name: "get_trip",
    title: "Get a trip",
    description: "Read one trip with its days, stops, members and conflicts.",
    handler: getTrip,
    path: "/api/v1/trips/{tripId}",
    annotations: READ,
  },
  {
    name: "create_trip",
    title: "Create a trip",
    description:
      "Create a new trip you own, with a name and optionally a start date, or a start and end date (YYYY-MM-DD). " +
      "Needs trips:write, so a token scoped to one trip cannot create a trip. Answers the trip with its `tripId`; add days and stops with add_day and add_stop. " +
      "Every change to a trip can be undone with undo_trip_change.",
    handler: createTrip,
    path: "/api/v1/trips",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "update_trip",
    title: "Update a trip",
    description:
      "Change a trip's name, dates, currency or budget, in any combination, as one change. Changing the dates adds or " +
      "drops days to match. Needs trips:write. " +
      "Every trip change is undoable with undo_trip_change.",
    handler: patchTrip,
    path: "/api/v1/trips/{tripId}",
    // The fields sent replace what was there.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "add_day",
    title: "Add a day to a trip",
    description:
      "Add an empty day to the end of a trip. Needs current:write on a trip that is current, otherwise trips:write. " +
      "Every trip change is undoable with undo_trip_change.",
    handler: addDay,
    path: "/api/v1/trips/{tripId}/days",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "add_stop",
    title: "Add a stop to a trip",
    description:
      "Add a stop to a day of a trip, or leave `dayId` out to put it in the unscheduled backlog. Give a `location` " +
      "from search_places for exact coordinates; a bare name is geocoded for you. Needs current:write on a trip that " +
      "is current, otherwise trips:write. Every trip change is undoable with undo_trip_change.",
    handler: addStop,
    path: "/api/v1/trips/{tripId}/activities",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "update_stop",
    title: "Edit or move a stop",
    description:
      "Edit a stop's details, or move it: `dayId` names another day (null is the unscheduled backlog) and `position` " +
      "its place there. Details and a move may be sent together and land together. Needs current:write on a trip that " +
      "is current, otherwise trips:write. Every trip change is undoable with undo_trip_change.",
    handler: patchStop,
    path: "/api/v1/trips/{tripId}/activities/{activityId}",
    // The fields sent replace what the stop had.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "apply_playbook_to_trip",
    title: "Apply a Playbook to a trip",
    description:
      "Add a Playbook's days and stops to a trip, appended after its days or merged into them by start time, as one " +
      "change. Needs trips:write. Nothing already on the trip is removed or moved. " +
      "The whole application is undoable with one undo_trip_change.",
    handler: applyPlaybook,
    path: "/api/v1/trips/{tripId}/playbook-applications",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "undo_trip_change",
    title: "Undo the last change to a trip",
    description:
      "Undo the most recent change to a trip, whoever made it and however it was made. Needs current:write on a trip " +
      "that is current, otherwise trips:write. Each call undoes one more change, so call it once per change to take back.",
    handler: undoTripChange,
    path: "/api/v1/trips/{tripId}/history/undo",
    // It reverses a change, and a second call reverses another.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "set_trip_cover",
    title: "Set a trip's cover photo",
    description: `Set the cover photo of a trip you can edit, replacing any it had. ${COVER_URL} ${POSITION}`,
    handler: setTripCover,
    path: "/api/v1/trips/{tripId}/cover",
    annotations: SET_COVER,
  },
  {
    name: "move_trip_cover",
    title: "Reposition a trip's cover photo",
    description: `Move where the cover photo of a trip you can edit is framed, without changing the photo. ${POSITION}`,
    handler: moveTripCover,
    path: "/api/v1/trips/{tripId}/cover",
    annotations: MOVE_COVER,
  },
  {
    name: "list_notebook_pages",
    title: "List a trip's Notebook pages",
    description: "List the Notebook pages (research notes, packing lists and the like) on one of your trips.",
    handler: listPages,
    path: "/api/v1/trips/{tripId}/pages",
    annotations: READ,
  },
  {
    name: "get_notebook_page",
    title: "Get a Notebook page",
    description: "Read one Notebook page on a trip.",
    handler: getPage,
    path: "/api/v1/trips/{tripId}/pages/{pageId}",
    annotations: READ,
  },
  {
    name: "create_notebook_page",
    title: "Create a Notebook page",
    description:
      "Add a Notebook page (research notes, a packing list) to a trip you can edit. Needs notebook:write. " +
      "`context.tripId` must be the trip's own id. Content is a document of blocks, as get_notebook_page returns it.",
    handler: createPage,
    path: "/api/v1/trips/{tripId}/pages",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "update_notebook_page",
    title: "Update a Notebook page",
    description: "Change a Notebook page on a trip you can edit. The fields you send replace what was there.",
    handler: patchPage,
    path: "/api/v1/trips/{tripId}/pages/{pageId}",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

/** The tool table the developers page and `/agents.md` draw: each tool with the scope its handler declares. */
export const TOOL_SCOPES = mcpToolScopes(TOOLS);
