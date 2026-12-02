// The main tour: eight chapters, about 3½ minutes at 1×. Short captions that sit next
// to the action, and only as much reading time as they need.
import { DEFAULT_VIEW } from "../../nav/navConfig";
import { mapDemo, type LatLon, type MapDemoStatus } from "../registry";
import type { Tour, TourCtx } from "../types";

// The Ask the Map question: a verified example from the EE & DER use-case page.
export const EV_QUESTION = "Show customers the EV detector flags who are not on an EV rate";
// Close enough that a hex is a clear target, still on the hex view (H3 res 8
// up to zoom 11, dots from 11).
const HOT_ZOOM = 10.85;
// Half-size of the drawn box, in degrees (about 5 × 5 km near Chicago).
const BOX_HALF = { lat: 0.022, lon: 0.03 };

const cellsDrawn = (s: MapDemoStatus) => !s.cellsLoading && s.cellCount > 0;

// Until the map's status passes the check twice in a row (or the time's up).
// The first look is a beat after the call, once the render the tour just
// asked for (reset, a new layer, a camera move) has happened, so it isn't
// passed by the previous render's cells.
async function until(ctx: TourCtx, check: (s: MapDemoStatus) => boolean, ms = 8_000) {
  const end = Date.now() + ms;
  let streak = 0;
  while (Date.now() < end) {
    await ctx.wait(150);
    const s = mapDemo()?.status();
    streak = s && !s.moving && check(s) ? streak + 1 : 0;
    if (streak >= 2) return;
  }
}

// The map with nothing open, on the Explorer.
function home({ app, map }: TourCtx) {
  app.closeDrawer();
  app.navigate(DEFAULT_VIEW);
  map.reset();
}

type Hot = { h3: string; at: LatLon };

// The hot spot the tour keeps coming back to: the reddest hex on the
// territory view, picked once.
function hotSpot(ctx: TourCtx): Hot | null {
  const known = ctx.memo.hot as Hot | undefined;
  if (known) return known;
  const c = ctx.map.hottestCell();
  if (c) ctx.memo.hot = c;
  return c;
}

// The territory, drawn, with the hot spot picked.
async function territory(ctx: TourCtx, ms: number) {
  home(ctx);
  ctx.map.frameTerritory(ctx.dur(ms));
  await until(ctx, cellsDrawn);
  hotSpot(ctx);
}

// Centred on the hot spot, close in.
async function overHotSpot(ctx: TourCtx, ms: number) {
  const hot = hotSpot(ctx);
  if (!hot) return;
  ctx.map.flyTo(hot.at, HOT_ZOOM, ctx.dur(ms));
  await until(ctx, cellsDrawn);
}

function box(at: LatLon): [number, number][] {
  const { lat, lon } = at;
  return [
    [lon - BOX_HALF.lon, lat - BOX_HALF.lat], [lon + BOX_HALF.lon, lat - BOX_HALF.lat],
    [lon + BOX_HALF.lon, lat + BOX_HALF.lat], [lon - BOX_HALF.lon, lat + BOX_HALF.lat],
  ];
}
const corner = (dLat: number, dLon: number) => (ctx: TourCtx) => {
  const at = hotSpot(ctx)?.at;
  return at ? { lat: at.lat + dLat * BOX_HALF.lat, lon: at.lon + dLon * BOX_HALF.lon } : null;
};

export const MAIN_TOUR: Tour = {
  id: "main",
  title: "Customer 360 tour",
  chapters: [
    {
      id: "territory",
      title: "The territory",
      setup: (ctx) => territory(ctx, 900),
      steps: [
        {
          id: "welcome",
          caption: "This is the live app on the whole customer base. Every number is a real query. Click anywhere to take over.",
          doneWhen: cellsDrawn,
        },
        {
          id: "legend",
          caption: "Hexes are coloured by complaints per 1,000 customers over 90 days. Red is where they cluster.",
          cursor: { el: "legend" },
          click: false,
          spot: "legend",
        },
        {
          id: "grain-customer",
          caption: "Switch the grain to Customer and every layer re-counts by customer.",
          cursor: { el: "grain" },
          action: ({ map }) => map.setGrain("customer"),
          doneWhen: cellsDrawn,
        },
        {
          id: "grain-premise",
          caption: "Back to Premise: where the meters, outages and solar panels are.",
          cursor: { el: "grain" },
          action: ({ map }) => map.setGrain("premise"),
          doneWhen: cellsDrawn,
        },
      ],
    },
    {
      id: "hot-spot",
      title: "Into a hot spot",
      setup: (ctx) => territory(ctx, 600),
      steps: [
        {
          id: "fly",
          caption: "Let's fly into the reddest hex.",
          action: (ctx) => overHotSpot(ctx, 1_800),
          doneWhen: cellsDrawn,
          dwellMs: 500,
        },
        {
          id: "click-hex",
          caption: "Click it, and its premises become the focus group.",
          cursor: { at: (ctx) => hotSpot(ctx)?.at ?? null },
          action: (ctx) => { const h = hotSpot(ctx); if (h) ctx.map.selectCell(h.h3); },
          doneWhen: (s) => s.focusReady,
          dwellMs: 1_600,
        },
        {
          id: "rail",
          caption: "The rail profiles exactly who's there: payment stress, critical care, complaint themes, outage minutes.",
          cursor: { el: "focus-rail" },
          click: false,
          spot: "focus-rail",
        },
      ],
    },
    {
      id: "pv",
      title: "Solar nobody registered",
      needs: ["pv"],
      setup: home,
      steps: [
        {
          id: "fly",
          caption: "A single-family home. Nothing on record says it has solar.",
          action: ({ app, cast }) => app.focusPremise(cast.pv!.premise_number, cast.pv!.at),
          doneWhen: (s) => s.drillOpen,
        },
        {
          id: "open",
          caption: "Open its full profile.",
          cursor: { el: "open-full" },
          action: ({ app, cast }) => app.openSubject({ kind: "premise", premiseNumber: cast.pv!.premise_number, lat: cast.pv!.at.lat, lon: cast.pv!.at.lon }),
          doneWhen: (_s, { app }) => app.drawerOpen(),
          dwellMs: 400,
        },
        {
          id: "alert",
          caption: "The smart meter says otherwise. The PV detector flags likely unregistered solar: a line-crew safety issue and a gap in the DER forecast.",
          cursor: { el: "premise-alerts" },
          click: false,
          spot: "premise-alerts",
        },
        {
          id: "load-profile",
          caption: "The evidence is the hourly load profile the detector reads.",
          cursor: { el: "load-profile", scroll: true },
          click: false,
          spot: "load-profile",
        },
      ],
    },
    {
      id: "chain",
      title: "One customer, many sites",
      needs: ["chain"],
      setup: home,
      steps: [
        {
          id: "sites",
          caption: "Customers aren't premises. This chain is one customer across several sites.",
          action: ({ app, cast }) => app.showLocations(cast.chain!.sites, cast.chain!.account_number),
          doneWhen: (s) => s.drillOpen,
        },
        {
          id: "open",
          caption: "Its profile brings every site together: billing, usage, complaints, programs.",
          cursor: { el: "open-full" },
          action: ({ app, cast }) => app.openSubject({ kind: "customer", accountNumber: cast.chain!.account_number }),
          doneWhen: (_s, { app }) => app.drawerOpen(),
        },
        {
          id: "picker",
          caption: "The premise picker moves between its sites.",
          cursor: { el: "pivot-chips" },
          click: false,
          spot: "pivot-chips",
        },
      ],
    },
    {
      id: "owner",
      title: "The owner",
      needs: ["landlord"],
      setup: ({ app }) => { app.navigate(DEFAULT_VIEW); },
      steps: [
        {
          id: "open",
          caption: "Behind the tenants there's often a landlord, with the whole portfolio in one place.",
          action: ({ app, cast }) => app.openSubject({ kind: "owner", ownerNumber: cast.landlord!.owner_number }),
          doneWhen: (_s, { app }) => app.drawerOpen(),
        },
        {
          id: "frame",
          caption: "Frame the portfolio and every property shows on the map: one conversation for arrears or outreach.",
          cursor: { el: "frame-portfolio" },
          action: ({ app, cast }) => app.showLocations(cast.landlord!.sites),
          doneWhen: (_s, { app }) => !app.drawerOpen(),
        },
      ],
    },
    {
      id: "focus-group",
      title: "Build a focus group",
      setup: async (ctx) => {
        // Jumped straight here: the hot spot is picked on the territory view.
        if (ctx.memo.hot) home(ctx);
        else await territory(ctx, 900);
        await overHotSpot(ctx, 1_500);
      },
      steps: [
        {
          id: "ways",
          caption: "A hex is one way to build a group. You can also use words, filters, or draw one.",
          cursor: { el: "build-focus" },
          click: false,
          spot: "build-focus",
        },
        {
          id: "draw",
          caption: "Drag a box, and everything under it becomes the focus group.",
          drag: { from: { at: corner(1, -1) }, to: { at: corner(-1, 1) } },
          action: (ctx) => { const at = hotSpot(ctx)?.at; if (at) ctx.map.selectShape(box(at)); },
          doneWhen: (s) => s.focusReady && s.canSave,
        },
        {
          id: "save",
          caption: "Save it. The definition re-runs on fresh data next time.",
          cursor: { el: "save-focus" },
          action: async (ctx) => {
            // Once per run: a resume that replays this step keeps the first.
            if (ctx.memo.savedId) return;
            const id = await ctx.map.saveGroup("Demo · Complaint hot spot");
            if (id) { ctx.savedGroup(id); ctx.memo.savedId = id; }
          },
          dwellMs: 1_500,
        },
        {
          id: "my-groups",
          caption: "My Focus Groups keeps them all, with notes and the figures from when each was saved.",
          cursor: { el: "nav-my-focus-groups" },
          action: ({ app }) => app.navigate("my-focus-groups"),
        },
      ],
    },
    {
      id: "ask",
      title: "Ask the map",
      setup: (ctx) => territory(ctx, 900),
      steps: [
        {
          id: "type",
          caption: "Or just ask, in plain words.",
          cursor: { el: "chat-input" },
          action: async (ctx) => {
            for (let i = 1; i <= EV_QUESTION.length; i += 2) {
              ctx.map.setAskText(EV_QUESTION.slice(0, i));
              await ctx.wait(ctx.dur(35));
            }
            ctx.map.setAskText(EV_QUESTION);
          },
          dwellMs: 300,
        },
        {
          id: "ask",
          caption: "The agent writes SQL over the governed tables and answers with a set of customers.",
          action: ({ map }) => map.ask(EV_QUESTION),
          doneWhen: (s) => !s.asking && (s.lastAnswer === "done" || s.lastAnswer === "error"),
          timeoutMs: 120_000,
          dwellMs: 600,
        },
        {
          id: "answer",
          caption: "The answer lands on the map as a focus group, ready to save, refine, or hand to a program team.",
          doneWhen: (s) => !s.focusActive || s.focusReady,
        },
      ],
    },
    {
      id: "your-turn",
      title: "Your turn",
      setup: () => {},
      steps: [
        { id: "search", caption: "Search any address, city or account.", cursor: { el: "search" }, click: false, spot: "search" },
        { id: "build", caption: "Build your own focus group.", cursor: { el: "build-focus" }, click: false, spot: "build-focus" },
        { id: "chat", caption: "Or ask your own question. The app is yours.", cursor: { el: "chat-input" }, click: false, spot: "chat-input" },
      ],
    },
  ],
};

export const TOURS: Record<string, Tour> = { main: MAIN_TOUR };
