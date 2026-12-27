"use client";
import type { WidgetContext } from "@tc/pages";
import { usePhoneAsk } from "@/components/nav/phoneAsk";
import { useSavedReader } from "./savedReader";

/**
 * What this reader may do from a notebook beyond reading (M52 decision 20),
 * as `WidgetContext` carries it.
 *
 * Read from what the trip's screen offers (`usePhoneAsk`), not decided here: a
 * screen offers its chat only where the reader can see it (`hasChat` on the
 * board), and says a trip is solo only to its one traveler. A share link's
 * page offers neither, so it is false there with no check of its own.
 *
 * Never the public reader's (M58): a stranger's widgets are resolved on the
 * server (`toPublicNotebookView`), and no browser resolves one.
 */
export function useReaderCapabilities(): Pick<WidgetContext, "canChat" | "chat" | "soloTrip"> {
  const entry = usePhoneAsk();
  // The saved trip is a member's: a widget for members is there, saying it needs a connection.
  const saved = useSavedReader() !== null;
  const soloTrip = entry?.soloTrip === true;
  return { canChat: saved || entry?.chat !== undefined || soloTrip, chat: entry?.chat?.messages ?? null, soloTrip };
}
