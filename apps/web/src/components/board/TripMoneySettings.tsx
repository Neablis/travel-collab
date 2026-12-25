"use client";

import { X } from "lucide-react";
import type { Money, TripCommand } from "@tc/contracts";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/ui/form-field";
import { NativeSelect } from "@/components/ui/native-select";
import { MoneyInput } from "./MoneyInput";

const CURRENCIES = ["USD", "EUR", "GBP", "JPY", "CAD", "AUD", "CHF"] as const;

export function TripMoneySettings({
  tripId,
  currency,
  budget,
  disabled = false,
  onCommand,
}: {
  tripId: string;
  currency: string;
  budget: Money | null;
  // A viewer executes no planning command, so their copy of these controls is
  // inert rather than merely refused at the server (M11 link 3).
  disabled?: boolean;
  onCommand: (command: TripCommand) => void;
}) {
  return (
    // Redesign layout (Task 4.2, current/…dc.html:849-900): budget Input
    // first then Currency select second — the reverse of this component's old
    // plain flex-column order. Dispatch logic below is untouched.
    //
    // **Two equal columns, and it used to be `1fr 130px`.** Mitchell, Vercel
    // Toolbar comment on the PR #196 preview, 2026-09-20: *"in the trip
    // settings, make the currency type 'USD' box the same size as the input
    // for how much is the budget"*. On a 411px phone the fixed 130px left the
    // currency box visibly narrower than the field beside it, which reads as
    // two different kinds of control rather than one row.
    //
    // `grid-cols-2` rather than a second computed split: it is a scale class,
    // so the arbitrary-value inline style and its `no-restricted-syntax`
    // exception both go with it. One fewer place where geometry is spelled in
    // pixels the token scale cannot see.
    // A `fieldset` rather than a `disabled` prop threaded to each control:
    // it natively disables every form element beneath it, including the
    // currency <select> and MoneyInput (which has no `disabled` prop of its
    // own), and it keeps covering anything added here later.
    <fieldset disabled={disabled} className="grid grid-cols-2 gap-2.5 border-0 p-0">
      {/* No helper copy: "Used for the over-budget warning across lenses."
          was dropped in the 2026-08-30 design pass (Mitchell, on the
          preview). It previously sat in `hint` rather than `description`
          precisely so it rendered *below* the input — a `description` here
          pushed this row's input out of vertical alignment with Currency's,
          which has no helper copy of its own. Removing it keeps that
          alignment for the same reason: neither field carries any now. The
          matching field in NewTripWizard lost the same sentence. */}
      <FormField id="trip-budget" label="Total for the trip">
        <div className="relative">
          <MoneyInput
            id="trip-budget"
            value={budget}
            currency={currency}
            onChange={(money) => onCommand({ type: "SetTripBudget", tripId, budget: money })}
            className={budget !== null ? "pr-8" : undefined}
          />
          {/* Mitchell: "Put a X at the end of the budget input to clear, we
              dont need a clear budget button." Reuses TripDateControl's #19
              clear-X pattern (ghost icon Button, ARIA name "Clear <field>",
              only rendered when there's a value to clear) rather than a
              second clear-button style — just laid trailing-inside the input
              instead of beside it, since a budget figure and its clear-X
              read as one control the way the date's don't. */}
          {budget !== null && !disabled && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Clear budget"
              className="absolute right-0.5 top-1/2 -translate-y-1/2"
              onClick={() => onCommand({ type: "SetTripBudget", tripId, budget: null })}
            >
              <X className="size-3.5" aria-hidden />
            </Button>
          )}
        </div>
      </FormField>
      <FormField id="trip-currency" label="Currency">
        <NativeSelect
          id="trip-currency"
          aria-label="Currency"
          // `Input`'s height, so the row lines up: `NativeSelect` has no phone floor of its own.
          className="min-h-11 fine:min-h-0"
          value={currency}
          onChange={(e) => onCommand({ type: "SetTripCurrency", tripId, currency: e.target.value })}
        >
          {CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </NativeSelect>
      </FormField>
    </fieldset>
  );
}
