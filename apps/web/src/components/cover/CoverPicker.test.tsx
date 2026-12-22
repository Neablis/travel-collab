import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { TripCover } from "@tc/contracts";
import { tripCoverFactory } from "@tc/factories";
import type { CoverResult } from "@/lib/apiClient";
import { Dialog } from "@/components/ui/dialog";
import { CoverPicker, type CoverApi } from "./CoverPicker";

// The picker's *Use an image link* mode (M69 D9-D11). The picker's search and
// pick are covered through `CoverSection.test.tsx`; this file owns the link.

const LINK = "https://photos.example.com/harbour.jpg";

const urlCover: TripCover = {
  source: "url",
  url: LINK,
  alt: "Boats in the harbour",
  credit: { name: "Ana Reis", url: "https://photos.example.com/ana" },
  position: 50,
  proxySrc: "/api/cover-proxy?u=x",
};

function apiWith(setUrl: CoverApi["setUrl"]): CoverApi {
  return {
    read: vi.fn(async () => ({ ok: true as const, value: null })),
    search: vi.fn(async () => ({ ok: true as const, value: [] })),
    set: vi.fn(),
    setUrl,
    clear: vi.fn(),
  };
}

const ok = async (): Promise<CoverResult<TripCover>> => ({ ok: true, value: urlCover });

async function openMode() {
  await userEvent.click(await screen.findByRole("button", { name: "Use an image link" }));
}

describe("CoverPicker — Use an image link", () => {
  it("sends the link with its credit and description, says it is checking, and reports the new cover", async () => {
    let finish: (r: CoverResult<TripCover>) => void = () => {};
    const setUrl = vi.fn(() => new Promise<CoverResult<TripCover>>((resolve) => (finish = resolve)));
    const onChange = vi.fn();
    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={tripCoverFactory.build()} onChange={onChange} />);

    await openMode();
    expect(screen.getByText("Use an image you have the right to share.")).toBeTruthy();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), LINK);
    await userEvent.type(screen.getByRole("textbox", { name: "Credit name (optional)" }), "Ana Reis");
    await userEvent.type(screen.getByRole("textbox", { name: "Credit link (optional)" }), "https://photos.example.com/ana");
    await userEvent.type(screen.getByRole("textbox", { name: "Description (optional)" }), "Boats in the harbour");
    await userEvent.click(screen.getByRole("button", { name: "Use this image" }));

    expect(setUrl).toHaveBeenCalledWith({
      url: LINK,
      alt: "Boats in the harbour",
      credit: { name: "Ana Reis", url: "https://photos.example.com/ana" },
    });
    expect((await screen.findByRole("status")).textContent).toBe("Checking the image…");
    expect(onChange).not.toHaveBeenCalled();

    finish({ ok: true, value: urlCover });
    await screen.findByRole("button", { name: "Use an image link" });
    expect(onChange).toHaveBeenCalledWith(urlCover);
    expect(screen.queryByRole("textbox", { name: "Image link" })).toBeNull();
  });

  it("sends only the link when nothing else is given", async () => {
    const setUrl = vi.fn(ok);
    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={null} />);
    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), LINK);
    await userEvent.click(screen.getByRole("button", { name: "Use this image" }));
    expect(setUrl).toHaveBeenCalledWith({ url: LINK, alt: null, credit: null });
  });

  it("shows a refused link's reason inline, changes nothing and keeps what was typed", async () => {
    const setUrl = vi.fn(
      async (): Promise<CoverResult<TripCover>> => ({
        ok: false,
        error: { status: 422, message: "cover-url-rejected", reason: "not-an-image" },
      }),
    );
    const onChange = vi.fn();
    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={null} onChange={onChange} />);
    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), "https://photos.example.com/page.html");
    await userEvent.click(screen.getByRole("button", { name: "Use this image" }));

    expect((await screen.findByRole("alert")).textContent).toBe("That link isn't an image.");
    expect(onChange).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "Image link" }) as HTMLInputElement).value).toBe(
      "https://photos.example.com/page.html",
    );
  });

  it("says so when the person has used up their links for the hour", async () => {
    const setUrl = vi.fn(
      async (): Promise<CoverResult<TripCover>> => ({
        ok: false,
        error: { status: 429, message: "slow down", reason: "user", retryAfterSeconds: 120 },
      }),
    );
    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={null} />);
    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), LINK);
    await userEvent.click(screen.getByRole("button", { name: "Use this image" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/a lot of image links/);
  });

  it("submits on Enter and closes on Escape without sending anything", async () => {
    const setUrl = vi.fn(ok);
    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={null} />);
    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), `${LINK}{Escape}`);
    expect(screen.queryByRole("textbox", { name: "Image link" })).toBeNull();
    expect(setUrl).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Use an image link" }).matches(":focus")).toBe(true);

    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), `${LINK}{Enter}`);
    expect(setUrl).toHaveBeenCalledTimes(1);
  });

  // Both hosts (the trip settings sheet, the day's cover dialog) are Radix
  // layers, whose Escape listener runs before any React handler. Bare, the
  // picker's own Esc looked right and the dialog still closed under it.
  it("closes only the link mode on Escape inside a dialog, and keeps what was typed", async () => {
    const onOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onOpenChange} title="Cover photo">
        <CoverPicker api={apiWith(vi.fn(ok))} canEdit initial={null} heading={false} />
      </Dialog>,
    );
    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), LINK);
    await userEvent.type(screen.getByRole("textbox", { name: "Credit name (optional)" }), "Ana Reis");
    await userEvent.type(screen.getByRole("textbox", { name: "Description (optional)" }), "Boats");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Image link" })).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "Cover photo" });

    await userEvent.click(within(dialog).getByRole("button", { name: "Use an image link" }));
    expect((screen.getByRole("textbox", { name: "Image link" }) as HTMLInputElement).value).toBe(LINK);
    expect((screen.getByRole("textbox", { name: "Credit name (optional)" }) as HTMLInputElement).value).toBe("Ana Reis");
    expect((screen.getByRole("textbox", { name: "Description (optional)" }) as HTMLInputElement).value).toBe("Boats");

    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Image link" })).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Use an image link" }).matches(":focus")).toBe(true);

    // With the link mode closed again, one Escape is the dialog's own.
    await userEvent.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("leaves an Escape from outside the picker to the dialog, link mode still open", async () => {
    const onOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onOpenChange} title="Cover photo">
        <button type="button">Elsewhere in the dialog</button>
        <CoverPicker api={apiWith(vi.fn(ok))} canEdit initial={null} heading={false} />
      </Dialog>,
    );
    await openMode();
    screen.getByRole("button", { name: "Elsewhere in the dialog" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.getByRole("textbox", { name: "Image link" })).toBeTruthy();
  });

  it("lets Escape dismiss the dialog while the link is being checked", async () => {
    const onOpenChange = vi.fn();
    const setUrl = vi.fn(() => new Promise<CoverResult<TripCover>>(() => {}));
    render(
      <Dialog open onOpenChange={onOpenChange} title="Cover photo">
        <CoverPicker api={apiWith(setUrl)} canEdit initial={null} heading={false} />
      </Dialog>,
    );
    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), `${LINK}{Enter}`);
    expect(setUrl).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("words the server's own refusal to fetch (reason offline) as no fault of the link", async () => {
    const setUrl = vi.fn(
      async (): Promise<CoverResult<TripCover>> => ({
        ok: false,
        error: { status: 422, message: "refused", reason: "offline" },
      }),
    );
    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={null} />);
    await openMode();
    await userEvent.type(screen.getByRole("textbox", { name: "Image link" }), LINK);
    await userEvent.click(screen.getByRole("button", { name: "Use this image" }));
    expect((await screen.findByRole("alert")).textContent).toBe("We can't fetch images right now. Try again later.");
  });

  it("offers no link mode to someone who may not change the cover, and none that sends an empty link", async () => {
    const setUrl = vi.fn(ok);
    const { unmount } = render(<CoverPicker api={apiWith(setUrl)} canEdit={false} initial={null} />);
    expect(screen.queryByRole("button", { name: "Use an image link" })).toBeNull();
    unmount();

    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={null} />);
    await openMode();
    expect((screen.getByRole("button", { name: "Use this image" }) as HTMLButtonElement).disabled).toBe(true);
  });

  const hang = () => vi.fn(() => new Promise<CoverResult<TripCover>>(() => {}));
  const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;
  const submitButton = () => screen.getByRole("button", { name: "Use this image" }) as HTMLButtonElement;

  // PR 893: a removal or pick made while the check is out would be overwritten by the slower link save.
  it("offers no other way to change the cover while a link is being checked", async () => {
    render(<CoverPicker api={apiWith(hang())} canEdit initial={tripCoverFactory.build()} />);
    expect(await screen.findByRole("button", { name: "Edit cover" })).toBeTruthy();
    await openMode();
    await userEvent.type(field("Image link"), `${LINK}{Enter}`);
    expect(screen.queryByRole("button", { name: "Edit cover" })).toBeNull();
  });

  it("keeps a saved link's cover when the opening read answers late", async () => {
    let answer!: (r: { ok: true; value: TripCover | null }) => void;
    const api = apiWith(vi.fn(ok));
    api.read = vi.fn(() => new Promise<{ ok: true; value: TripCover | null }>((resolve) => (answer = resolve)));
    render(<CoverPicker api={api} canEdit />);
    await openMode();
    await userEvent.type(field("Image link"), `${LINK}{Enter}`);
    expect(await screen.findByRole("img", { name: "Boats in the harbour" })).toBeTruthy();
    await act(async () => answer({ ok: true, value: null }));
    expect(screen.getByRole("img", { name: "Boats in the harbour" })).toBeTruthy();
  });

  it("asks for a credit name rather than dropping a credit link given alone", async () => {
    const setUrl = vi.fn(ok);
    render(<CoverPicker api={apiWith(setUrl)} canEdit initial={null} />);
    await openMode();
    await userEvent.type(field("Image link"), LINK);
    await userEvent.type(field("Credit link (optional)"), "https://photos.example.com/ana{Enter}");
    expect(screen.getByRole("alert").textContent).toBe("Add a credit name to go with the credit link.");
    expect(setUrl).not.toHaveBeenCalled();
  });

  it("cannot be folded away or edited while the link is being checked, and keeps focus on the button", async () => {
    render(<CoverPicker api={apiWith(hang())} canEdit initial={null} />);
    await openMode();
    await userEvent.type(field("Image link"), LINK);
    await userEvent.click(submitButton());
    expect(submitButton().disabled).toBe(false);
    expect(submitButton().getAttribute("aria-busy")).toBe("true");
    expect(submitButton().matches(":focus")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Use an image link" }));
    for (const name of ["Image link", "Credit name (optional)", "Credit link (optional)", "Description (optional)"]) {
      expect(field(name).readOnly, name).toBe(true);
    }
  });

  it("describes the link field with the rights notice", async () => {
    render(<CoverPicker api={apiWith(vi.fn(ok))} canEdit initial={null} />);
    await openMode();
    expect(screen.getByRole("textbox", { name: "Image link", description: "Use an image you have the right to share." })).toBeTruthy();
  });
});
