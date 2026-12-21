/** Register only the page being visited. Keep race processing off the home page. */
const pending = new Map<string, Promise<void>>();

export function loadRouteComponent(element: string): Promise<void> {
  let loaded = pending.get(element);
  if (!loaded) {
    loaded = registerRoute(element).catch((err) => {
      pending.delete(element);
      throw err;
    });
    pending.set(element, loaded);
  }
  return loaded;
}

async function registerRoute(element: string): Promise<void> {
  switch (element) {
    case "t0-home":
      await import("../html/t0-home.ts");
      break;
    case "t0-account":
      await import("../html/t0-account.ts");
      break;
    case "t0-signup":
      await import("../html/t0-signup.ts");
      break;
    case "t0-athletes":
      await import("../html/t0-athletes.ts");
      break;
    case "t0-race-new":
      await import("../html/t0-race-new.ts");
      break;
    case "t0-athlete-profile":
      await import("../html/t0-athlete-profile.ts");
      break;
    case "t0-race":
      await Promise.all([
        import("../html/t0-race.ts"),
        import("../html/t0-not-found.ts"),
        import("../html/t0-startlist.ts"),
        import("../html/t0-live.ts"),
        import("../html/t0-info.ts"),
        import("../html/t0-result.ts"),
        import("../html/t0-athlete-dialog.ts"),
      ]);
      break;
    default:
      await import("../html/t0-not-found.ts");
  }
}
