"use client";

import { travellerIds, type ActivityView, type NearbyStop } from "@tc/contracts";
import { useEffect, useRef, useState } from "react";
import { hasDirections, personNames } from "@tc/pages";
import { Banner } from "@/components/ui/banner";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { DataText } from "@/components/ui/data-text";
import { Text } from "@/components/ui/text";
import { ActivityEditor, type ActivityDayOption, type ActivityFormValue, type NamedGuest } from "@/components/board/ActivityEditor";
import { addActivityCommand } from "@/components/board/activityCommands";
import { editActivityCommands } from "@/components/board/editActivityCommands";
import { ActivityConflicts } from "@/components/trip/editor/ActivityConflicts";
import { useEditor } from "@/components/trip/context/EditorHost";
import { NoTripAccessBanner } from "@/components/no-access/NoTripAccess";
import { RECONNECT_TO_EDIT } from "@/lib/net";
import { useTrip, type DispatchResult } from "@/components/trip/context/TripProvider";
import { peopleNamesOf, personasOf } from "@/components/pages/people";
import { dayLabel } from "@/lib/dates";
import { toClockRange } from "@/lib/time";
import { useTimeFormat } from "@/components/account/PreferencesProvider";
import { fetchNearbyStops } from "@/lib/apiClient";
import { formatMoney } from "@/lib/formatMoney";
import { stopTotalLine } from "@/lib/cost";
import { displayPlace, legEnd } from "@/lib/place";
import { directionsUrl } from "@/lib/directions";
import { MODE_LABEL } from "@/lib/travelMode";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/cn";

// Behavior change #2 (M5 wave 2, resolves PR #11 comment #9): the activity
// editor is now a portable Sheet raised from EditorHost's own state, not
// rendered inline wherever a lens happens to trigger it. ActivityEditor's
// form markup/behavior is unchanged — this is only a new host surface.
//
// Redesign (Phase 7, Task 7.1): the "day note" block this used to render as a
// static paper sidecar is gone — its job (the day + slot-availability note)
// is now the design's real `Banner variant="success"`, computed live from
// Day/Start inside ActivityEditor itself (via fitIntoDay), not a one-shot
// value handed down here. This component's remaining job is just building
// the per-day option list (label + already-scheduled windows) that Banner
// needs, and wiring dayId correctly into AddActivity/UpdateActivity.
export function ActivityEditorSheet() {
  const { state, close, returnFocus } = useEditor();
  const { activeTrip, dispatch, dispatchBatch, canEditBoard, boardMode, access, myRole, accessLost } = useTrip();
  const open = state.mode !== null;
  // A form already open stays, with Save held, when the board stops being editable for a reason
  // other than the role (the signal dropped): swapping it for the read-only view would unmount it
  // and lose what was typed. A role that now only reads does swap it.
  const [hadForm, setHadForm] = useState(false);
  if (hadForm !== (open && (hadForm || canEditBoard))) setHadForm(!hadForm);
  // Held too for somebody no longer on the trip: the server would refuse the save, and the form
  // closing on it would take the words with it (KI-2026-10-05-h).
  const held = hadForm && (!canEditBoard || accessLost) && boardMode !== "read";
  // Opted in to suggest mode (W8): a suggester's save joins their draft, so
  // only a reader gets the read-only sheet.
  const readOnly = !canEditBoard && !held;
  // From the provider's live access (W18), which is re-read on every access
  // change, so someone who joins while the page is open is named here as in
  // People. `usePeople()` read it once, and named them "Traveler 2".
  const people = access === null ? null : peopleNamesOf(access.members);

  // A viewer never gets the form. This is the backstop for every caller of
  // `openEdit` the board surface does not own — MapLens, TimelineLens and
  // CalendarLens all raise the sheet, and all three are outside this change's
  // scope — so the sheet presents read-only regardless of which one opened it
  // (docs/reviews/2026-08-28-m11-pr71-review.md §5). The title changes with
  // it: "Edit activity" over a form nothing can save is a promise the sheet
  // does not keep. NOT the security boundary — the server refuses a viewer's
  // UpdateActivity/AddActivity independently, and TripProvider's own dispatch
  // gate refuses them before they reach the network.
  const title = readOnly ? "Activity" : state.mode === "edit" ? "Edit activity" : "Add a stop";

  const editingActivity: ActivityView | null =
    state.mode === "edit" && state.activityId !== undefined
      ? (activeTrip?.activities[state.activityId] ?? null)
      : null;

  // Seed a synthetic "initial" from the create-mode prefill so ActivityEditor's
  // existing initial-value mapping (ActivityView shape) can be reused unchanged.
  // Its timeWindow (e.g. TimelineLens's nextSlot) is also what ActivityEditor
  // reverse-maps into an initial "How long" selection (closestDurationLabel).
  //
  // `kind: "pending"` (`hold` before M28), not the contract's `"planned"` zero value: a stop a person
  // creates through this form is more likely to need booking than not, and the
  // picker should preselect that rather than an empty-reading default (Mitchell,
  // 2026-08-29). This is a UI default, not the domain's — a command that omits
  // `kind` still resolves to `planned` (decide.ts), and the fixture always
  // states a kind explicitly, so neither is touched by this.
  const createInitial: ActivityView | null =
    state.mode === "create" && state.prefill !== undefined
      ? {
          activityId: "",
          title: state.prefill.title ?? "",
          timeWindow: state.prefill.timeWindow ?? null,
          location: state.prefill.location ?? null,
          notes: state.prefill.notes ?? null,
          anchors: [],
          kind: state.prefill.kind ?? ("pending" as const),
          tags: [],
          cost: null,
          // M13 link 5. A stop being created is attributed to nobody until
          // somebody says otherwise — "nobody yet" and "everyone's business",
          // not "unknown".
          bookedBy: null,
          participants: [],
          addedBy: null,
          mode: state.prefill.mode ?? null,
          endLocation: null,
          pendingReason: null,
          flightNumber: null, booking: null,
        }
      : null;

  // Create mode gets its dayId straight from the openCreate() prefill (e.g.
  // TimelineLens's "Add stop"); edit mode looks up which day already lists
  // this activityId. Either can come back with no match (a MapLens
  // create-by-coordinate has no dayId; a backlog activity belongs to no
  // day) — ActivityEditor's own default-day effect handles that (falls back
  // to the first day in create mode, stays unselected in edit mode) rather
  // than this component guessing one.
  const editingActivityId = state.mode === "edit" ? state.activityId : undefined;
  // M52 decision 16: whenever the stop has coordinates, for an editor and a
  // viewer alike; a bare typed name gives Maps nothing to find. A transit stop
  // just before it on its day says how to get there.
  const editingDay = editingActivityId === undefined ? undefined : activeTrip?.days.find((d) => d.activityIds.includes(editingActivityId));
  const leadingIn = editingDay?.activityIds[editingDay.activityIds.indexOf(editingActivityId!) - 1];
  const leadingLeg = leadingIn === undefined ? undefined : activeTrip?.activities[leadingIn];
  const place = editingActivity?.location;
  const directionsHref = hasDirections(place)
    ? directionsUrl(place, leadingLeg?.kind === "transit" ? leadingLeg.mode : null)
    : null;
  // A suggester has no rack (W71), so a stop they add with no day named — the
  // header's bare "Add stop" — starts on the first day rather than in a drawer
  // they cannot open. The Day select then offers no "Unscheduled" at all.
  const defaultDayId =
    state.mode === "create"
      ? (state.prefill?.dayId ?? (boardMode === "suggest" ? activeTrip?.days[0]?.dayId : undefined))
      : editingActivityId !== undefined
        ? activeTrip?.days.find((d) => d.activityIds.includes(editingActivityId))?.dayId
        : undefined;

  // M34: library stops near the day being added to, fetched once per opening
  // and filtered as the person types (D5). Create mode only (D12). A failed
  // read is an empty list: suggestions are a convenience, and must never stand
  // between someone and adding a stop. Results are kept against the request
  // they answer, so a reply that lands after the sheet closed or moved on to
  // another day is never shown.
  //
  // Not refetched when the Day select changes: that choice lives in the
  // editor, and the list stays the one for the day the sheet opened on.
  // A MapLens double-click has a coordinate and no day: the coordinate is the
  // anchor distance is ranked from. `fetchNearbyStops` sends it only as a pair.
  const lat = state.mode === "create" ? state.prefill?.location?.lat : undefined;
  const lng = state.mode === "create" ? state.prefill?.location?.lng : undefined;
  const tripId = activeTrip?.tripId;
  const nearbyKey =
    open && !readOnly && state.mode === "create" && tripId !== undefined
      ? `${tripId}|${defaultDayId ?? ""}|${lat ?? ""}|${lng ?? ""}`
      : null;
  const [nearby, setNearby] = useState<{ key: string; stops: NearbyStop[] } | null>(null);
  useEffect(() => {
    // Closed (or editing): forget the last list. Reopening on the same day is
    // the same key, and a list kept across a close would show again at once,
    // and stay there if the new read failed (CodeRabbit, PR 334).
    if (nearbyKey === null || tripId === undefined) {
      setNearby(null);
      return;
    }
    let current = true;
    void fetchNearbyStops(tripId, { dayId: defaultDayId, lat, lng }).then((result) => {
      if (current && result.ok) setNearby({ key: nearbyKey, stops: result.value.stops });
    });
    return () => {
      current = false;
    };
  }, [nearbyKey, tripId, defaultDayId, lat, lng]);
  const nearbyStops = nearby !== null && nearby.key === nearbyKey ? nearby.stops : [];

  const memberIds = activeTrip?.members.map((m) => m.userId) ?? [];
  const names = activeTrip === null ? new Map<string, string>() : personNames(activeTrip, people, memberIds);
  const personas = access === null ? null : personasOf(access.members);
  const namedMembers = (activeTrip?.members ?? []).map(({ userId, travelling }) => ({
    userId,
    name: names.get(userId)!,
    travelling,
    avatar: personas?.[userId]?.avatar,
    color: personas?.[userId]?.color,
  }));

  // Guests ride on the provider's live access (guests spec P1): no separate
  // read — the board's poll re-reads access when `accessRev` moves, so the
  // picker's chips keep up with whoever the People panel just added, without
  // this sheet polling. Read for a viewer too, even though they never see
  // the form: the read-only cost line below divides by travellers, guests
  // included, so it needs the same list. `null` while the sheet is closed or
  // the access read is still out, so the editor holds off on calling a
  // picked guest departed meanwhile.
  const guests = open && access !== null ? access.guests : null;
  // A guest removed while this sheet is open is gone from the access read,
  // but a stop may still name them: every name the reads ever saw is kept so
  // the departed fallback can print it rather than "Former member".
  const guestNames = useRef(new Map<string, string>());
  useEffect(() => {
    for (const guest of guests ?? []) guestNames.current.set(guest.guestId, guest.name);
  }, [guests]);
  const namedGuests: NamedGuest[] = (guests ?? []).map((guest) => ({
    guestId: guest.guestId,
    name: guest.name,
    travelling: guest.travelling,
    linkedUserId: guest.linkedUserId,
  }));

  const dayOptions: ActivityDayOption[] =
    activeTrip?.days.map((day, index) => ({
      dayId: day.dayId,
      label: dayLabel(activeTrip.startDate, index),
      // Other stops already on this day, excluding whichever activity is
      // being edited — the same existing:Slot[] shape
      // `editActivityCommands` builds for fitIntoDay.
      existing: day.activityIds
        .filter((id) => id !== editingActivityId)
        .map((id) => activeTrip.activities[id]?.timeWindow)
        .filter((w): w is { start: string; end: string } => w !== null && w !== undefined),
    })) ?? [];

  // **Closed only once the change is accepted** (Mitchell, PR #269 preview:
  // "i cant add a stop, it just closes with no message"). This closed
  // unconditionally, so a refused command — every edit on a deleted trip, the
  // case he hit — shut the sheet and threw away what was typed, with the
  // reason on a line under the header that a scrolled board hides. A refusal
  // now keeps the sheet and the form as they are and says why, here. Cleared
  // whenever the sheet closes, so it never greets the next stop.
  const [refusal, setRefusal] = useState<string | null>(null);
  if (!open && refusal !== null) setRefusal(null);

  async function handleSave(value: ActivityFormValue, options?: { stay?: boolean }) {
    if (activeTrip === null) return;
    // Unreachable while the form is not rendered for a viewer; kept so the
    // gate does not depend on the render branch above staying correct.
    if (readOnly) return;
    // Both commands are built by `activityCommands`, which destructures every
    // `ActivityFormValue` field and asserts nothing is left over. That is the
    // standing fix the M18 comment that used to sit here asked for: the two
    // literals it warned about are gone, and a field added to the form is now
    // a compile error in one file rather than a silent drop in several.
    let result: DispatchResult = { ok: true };
    if (state.mode === "edit" && state.activityId !== undefined) {
      // A changed day is a move as well as an update, sent as one batch
      // (M41 D3); an unchanged one is the single update it always was.
      const commands = editActivityCommands(activeTrip, state.activityId, value);
      if (commands === null) return setRefusal("That day is no longer on the trip. Pick another.");
      result = commands.length === 1 ? await dispatch(commands[0]!) : await dispatchBatch(commands);
    } else if (state.mode === "create") {
      result = await dispatch(addActivityCommand(activeTrip.tripId, crypto.randomUUID(), value));
    }
    if (!result.ok) {
      setRefusal(result.message);
      return;
    }
    setRefusal(null);
    if (options?.stay !== true) close();
  }

  // M41 D4: the editor is where a stop is removed from, now that the rack's
  // cards carry no controls. Refused, it stays open and says why, like a save.
  async function handleRemove() {
    if (activeTrip === null || readOnly || state.activityId === undefined) return;
    const result = await dispatch({ type: "RemoveActivity", tripId: activeTrip.tripId, activityId: state.activityId });
    if (!result.ok) return setRefusal(result.message);
    close();
  }

  return (
    <Sheet
      title={title}
      open={open}
      onOpenChange={(next) => { if (!next) close(); }}
      // Back to what opened it — a stop's block, the palette's caller — when
      // that is still on the page (KI-2026-10-09-b).
      onCloseAutoFocus={(event) => {
        const back = returnFocus?.current;
        // Prevented already: focus was moved on during the exit (KI-2026-10-26-t).
        if (event.defaultPrevented || back == null || !back.isConnected) return;
        event.preventDefault();
        back.focus();
      }}
    >
      {open && editingActivityId !== undefined && activeTrip !== null && (
        // KI-43: every conflict naming this stop, dismissed ones included.
        // Edit mode only — a stop being created has no id yet, so nothing can
        // name it, and the domain has not run a rule against it either.
        <ActivityConflicts
          conflicts={activeTrip.conflicts}
          dismissedConflictIds={activeTrip.dismissedConflictIds}
          activityId={editingActivityId}
        />
      )}
      {open && directionsHref !== null && (
        // Leaves for the maps app, so a new tab, and Maps gets neither this
        // window nor the trip's URL.
        <a
          href={directionsHref}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mb-3 self-start")}
        >
          Directions
        </a>
      )}
      {open && readOnly && (
        <ReadOnlyActivity
          activity={editingActivity}
          // The access read carries the guests; the line re-renders when it
          // lands, from the members-only count meanwhile.
          travellerCount={travellerIds(activeTrip?.members ?? [], guests ?? []).length}
          onClose={close}
        />
      )}
      {open && !readOnly && refusal !== null && (
        <Banner variant="danger" className="mb-3" data-testid="activity-save-refused">
          {refusal} Nothing was saved.
        </Banner>
      )}
      {held && accessLost && <NoTripAccessBanner className="mb-3" />}
      {held && !accessLost && (
        <Banner variant="info" className="mb-3">
          {RECONNECT_TO_EDIT}
        </Banner>
      )}
      {open && !readOnly && (
        <ActivityEditor
          submitDisabled={held}
          // Edit mode's key includes whether the real activity has loaded
          // yet, not just its id — activeTrip is null only during a trip's
          // very first fetch (TripProvider never nulls it out again once
          // loaded), and nothing today can trigger openEdit before that
          // fetch resolves (every caller only renders a clickable activity
          // once activeTrip itself is non-null). Still worth guarding: if
          // that ever changes (e.g. a future deep-link opens edit mode on
          // load), a null `initial` would otherwise seed ActivityEditor's
          // fields blank once and never re-seed when the real data arrives
          // a moment later, since React reuses the instance across
          // re-renders with the same key — a save would then silently
          // overwrite real fields with blanks (CodeRabbit, PR #32).
          key={state.mode === "edit" ? `${state.activityId}-${editingActivity ? "loaded" : "pending"}` : "create"}
          mode={state.mode === "edit" ? "edit" : "create"}
          initial={state.mode === "edit" ? editingActivity : createInitial}
          days={dayOptions}
          defaultDayId={defaultDayId}
          tripCurrency={activeTrip?.currency ?? "USD"}
          // M13 link 5. The trip's own member list is the only vocabulary the
          // attribution controls offer, so an id from nowhere is not reachable
          // through the product — which is why the domain does not validate it.
          // Named by `personNames` over `PeopleProvider`'s names (mounted by
          // TripBoardScreen): "Traveler 2" until they land, never the id.
          members={namedMembers}
          // Guests, from the trip's access read above; the editor
          // counts a claimed guest as their member and writes `guestId` picks.
          // `null` until that read lands, so the editor holds off on
          // calling a picked guest departed meanwhile.
          guests={namedGuests}
          guestNames={guestNames.current}
          guestsLoaded={guests !== null}
          // M44: the booking's code is the editor's (the server strips it
          // below that), so an unknown role holds it back as a suggester's.
          canEditBooking={myRole === "editor" || myRole === "owner"}
          nearbyStops={nearbyStops}
          onSave={handleSave}
          onCancel={close}
          onRemove={state.mode === "edit" ? () => void handleRemove() : undefined}
        />
      )}
    </Sheet>
  );
}

// A viewer's presentation of the sheet: what the stop actually is, with no
// control that would dispatch. It exists because the notes field has no other
// surface in the app — dropping the sheet entirely for a viewer would hide
// real content, not just an affordance.
function ReadOnlyActivity({
  activity,
  travellerCount,
  onClose,
}: {
  activity: ActivityView | null;
  travellerCount: number;
  onClose: () => void;
}) {
  const clock = useTimeFormat();
  const destination = activity === null ? null : legEnd(activity);
  return (
    <div className="flex flex-col gap-3">
      {activity === null ? (
        <Text as="p" variant="secondary">
          You have view-only access to this trip.
        </Text>
      ) : (
        <>
          <Text as="p" className="font-medium">{activity.title}</Text>
          <DataText size="xs" className="block">
            {activity.timeWindow === null
              ? "No time yet"
              : toClockRange(activity.timeWindow.start, activity.timeWindow.end, clock)}
          </DataText>
          {activity.location && (
            <Text as="p" variant="secondary">{displayPlace(activity.location)}</Text>
          )}
          {/* The editable form names a leg's destination in its "Going to"
              field; a viewer, who gets no form, read only the origin here. */}
          {destination !== null && (
            <Text as="p" variant="secondary">Going to {displayPlace(destination)}</Text>
          )}
          {activity.kind === "transit" && activity.flightNumber !== null && (
            // Labelled by mode: the contract lets a train leg carry one too.
            <Text as="p" variant="secondary">
              {activity.mode === null ? "Number" : MODE_LABEL[activity.mode]} {activity.flightNumber}
            </Text>
          )}
          <DataText size="xs" className="block">
            {activity.cost === null ? "No cost yet" : `${formatMoney(activity.cost.amountMinor, activity.cost.currency)} per person`}
          </DataText>
          {/* The same line the editor shows under its Cost field (ADR-060). */}
          {activity.cost !== null && (
            <Text variant="muted" data-testid="activity-cost-total">
              {stopTotalLine(activity, travellerCount)}
            </Text>
          )}
          {activity.notes !== null && activity.notes !== "" && (
            <Text as="p" variant="secondary">{activity.notes}</Text>
          )}
          <Text as="p" variant="secondary">You have view-only access to this trip.</Text>
        </>
      )}
      <div className="flex justify-end">
        <Button variant="secondary" onClick={onClose}>Close</Button>
      </div>
    </div>
  );
}
