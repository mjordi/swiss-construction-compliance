import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import RecoveryConfirmationPage from "@/app/auth/recovery/confirm/page";

const params = new URLSearchParams();
vi.mock("next/navigation", () => ({ useSearchParams: () => params }));
vi.mock("@/components/SiteHeader", () => ({ default: () => null }));
vi.mock("@/context/LanguageContext", () => ({
  useLanguage: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  params.delete("token");
  vi.unstubAllGlobals();
});

describe("Better Auth password recovery", () => {
  it("prevents submission without a recovery token", () => {
    render(<RecoveryConfirmationPage />);
    expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
  });

  it("sends a token only when the user submits a new password", () => {
    const post = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", post);
    params.set("token", "one-time-token");
    render(<RecoveryConfirmationPage />);
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("settings-new-password"), {
      target: { value: "a-new-password" },
    });
    fireEvent.click(screen.getByRole("button"));
    expect(post).toHaveBeenCalledWith(
      "/api/auth/reset-password",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "one-time-token", newPassword: "a-new-password" }),
      }),
    );
  });
});
