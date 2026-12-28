// An event, as a river's lift is (`DayRiver`): the board that asks and the
// header that answers (`SuggestionsChip`) share no state but the trip, which
// whether a list is open is no part of.
/** Sent on `window` to open the header's list of suggestions. */
export const OPEN_SUGGESTIONS_EVENT = "tc-open-suggestions";

/** Opens the header's list of every pending suggestion, from anywhere on the trip's page. */
export function openSuggestionsList(): void {
  window.dispatchEvent(new Event(OPEN_SUGGESTIONS_EVENT));
}
