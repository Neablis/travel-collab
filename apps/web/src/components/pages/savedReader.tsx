"use client";
import { createContext, useContext, type ComponentType } from "react";
import type { SpendBreakdownChart } from "./blocks/SpendBreakdownChart";
import type { SpendByDayChart } from "./blocks/SpendByDayChart";
import type { TagBreakdownChart, TagsByDayChart } from "./blocks/TagCharts";

/**
 * Set by the saved trip (M70 D7) over the widgets it draws, and nowhere else:
 * nothing under it may ask the network or lead into the app. The charts come
 * with it because the saved view imports everything up front, so it cannot
 * wait on a chart's `lazy()` chunk (ADR-100 decision 4).
 */
export type SavedReaderValue = {
  SpendByDayChart: ComponentType<Parameters<typeof SpendByDayChart>[0]>;
  SpendBreakdownChart: ComponentType<Parameters<typeof SpendBreakdownChart>[0]>;
  TagBreakdownChart: ComponentType<Parameters<typeof TagBreakdownChart>[0]>;
  TagsByDayChart: ComponentType<Parameters<typeof TagsByDayChart>[0]>;
};

export const SavedReader = createContext<SavedReaderValue | null>(null);

/** The saved trip's stand-ins when drawing inside it, or `null` in the live app. */
export const useSavedReader = () => useContext(SavedReader);
