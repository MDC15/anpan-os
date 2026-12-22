import { Pane } from "../account/Pane";

/**
 * Server settings → Appearance → Main app: a placeholder for how the app itself looks once
 * signed in (a background picture for Home, Files and the App Store is planned). Listed now
 * so the Appearance group shows where that will live.
 */
export function MainAppSection({ hidden }: { hidden: boolean }) {
  return (
    <Pane
      title="Main app"
      description="How the app looks once you are signed in."
      hidden={hidden}
    >
      <p className="text-sm text-gray-400 max-w-2xl">
        Nothing to set here yet. A background picture for Home, Files and the App Store is planned for a later update.
      </p>
    </Pane>
  );
}
