import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Suspense } from "react";
import { SettingsFrame } from "@/admin/settings/settings-nav.tsx";
import { MissingNotice } from "@/admin/shell/page-missing.tsx";

// The settings area: its frame and the page itself below. An address no
// settings page matches shows the notice inside it, not a second page frame.
export const Route = createFileRoute("/admin/settings")({
  component: SettingsLayout,
  notFoundComponent: MissingNotice,
});

function SettingsLayout() {
  return (
    <SettingsFrame>
      {/* A settings page whose skeleton has not loaded yet suspends below the navigation. */}
      <Suspense>
        <Outlet />
      </Suspense>
    </SettingsFrame>
  );
}
