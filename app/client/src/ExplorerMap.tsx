import { useState, useMemo, useCallback, useRef, useEffect } from "react";
import Map, {
  Source,
  Layer,
  AttributionControl,
  NavigationControl,
  ScaleControl,
  type MapRef,
  type ViewStateChangeEvent,
  type MapLayerMouseEvent,
} from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";
import "./map/maplibreSetup";
import { cellToBoundary, cellToLatLng, getResolution, latLngToCell } from "h3-js";
import { useC360Query } from "./queryUtils";
import { rows } from "./queryUtils";
import { DeckOverlay } from "./DeckOverlay";
import { PremiseDrillCard, type InspectorSubject } from "./PremiseInspector";
import type { Grain } from "./subject";
import {
  type FilterState,
  emptyFilterState,
  toggleSet,
  activeFilterCount,
  filterStrings,
} from "./filters";
import {
  INITIAL_VIEW,
  LAYERS,
  h3ResolutionForZoom,
  colorForValue,
  CUSTOMER_DOT_RADIUS_METERS,
  POINTS_FETCH_ZOOM,
  POINTS_LIMIT,
  DOTS_FADE_START,
  DOTS_FADE_END,
  dotOpacityForZoom,
  PROGRAM_ADOPTION_PALETTE,
  derLabelForProgram,
  hexToRgb,
} from "./mapConstants";
import type { CellRow, ProgramCellRow, ActiveOutageCellRow, ActiveOutagePointRow, PointRow, Bounds } from "./mapTypes";
import { useViewportFetch, perfMark, perfMeasure } from "./hooks/useViewportFetch";
import { useTerritoryQuery } from "./hooks/useTerritoryQuery";
import { useTerritory } from "./map/useTerritory";
import { bitsToBase64, cohortSpreads, rowsToBits } from "./map/cohort";
import { type DotNum as DotNumField, type DotSet, type TerritoryOutagePoint, DOT_FLAG, EMPTY_DOTS, dotFlag, dotPaint, pointDots } from "./map/dots";
import type { Filters as TerritoryFilters, Grain as TerritoryGrain } from "./map/aggregate";
import { FOCUS_EXPLICIT_ID_CAP } from "./focusLimits";
import { registerBasemapProtocols } from "./map/basemapStyle";
import { BasemapControls } from "./map/BasemapControls";
import { useWarehouseStatusWhile } from "./hooks/useWarehouseStatusWhile";
import { usePrograms } from "./hooks/useReference";
import { padBounds, boundsContain, initialBoundsFromView, VIEWPORT_PAD, pointInPolygon, polygonsIntersect } from "./mapGeometry";
import { CustomerDrillPanel } from "./rail/CustomerDrillPanel";
import { registerMapCapture, useFeedbackContext } from "./feedback/registry";
import { fmtNum, numOrZero } from "./format";
import { type SavedFocusGroup, unusedGroupName } from "./appState";
import { registerMapDemo, type MapDemoHandle } from "./demo/registry";
import { stringsToTerritoryFilters } from "./map/savedGroups";
import { EMPTY_ROWS, type ProgramRow, type ActiveOutageIncidentRow, type TerritoryRow } from "./mapTypes";
import { cellsToGeoJSON, MIN_CUSTOMERS_FOR_COLOR, HEX_FILL_OPACITY, HEX_LINE_OPACITY, HEX_FILL_OPACITY_PINNED, HEX_LINE_OPACITY_PINNED, COHORT_OUTLINE_OPACITY, numericColorExpression, categoricalColorExpression } from "./map/choropleth";
import { MAP_PERF, mapPerf, type MapPerfProbe } from "./map/mapPerf";
import { COMPLAINT_THEME_LABEL } from "./mapConstants";
import { useDebounce } from "./hooks/useDebounce";
import { MapErrorBoundary } from "./MapErrorBoundary";
import { useGroupAnalytics } from "./rail/useGroupAnalytics";
import { MapLegend } from "./map/MapLegend";
import { FocusPanel } from "./rail/FocusPanel";
import { useFocusSet } from "./map/useFocusSet";
import { mapCanvasCapture } from "./map/mapCapture";
import { flyToBounds } from "./map/camera";
import { useAskTheMap } from "./rail/useAskTheMap";
import { useSavedFocusGroups } from "./rail/useSavedFocusGroups";
import { useBasemapLayer } from "./map/useBasemapLayer";
import { buildDeckLayers, deckTooltip } from "./map/deckLayers";
import { ExplorerContextBar } from "./map/ExplorerContextBar";
import { MapToolbar } from "./map/MapToolbar";
import { MapChat } from "./rail/MapChat";
import { FocusGroupBuilder } from "./rail/FocusGroupBuilder";

// Self-hosted basemap: register the pmtiles + glyph protocols before any
// <Map> mounts.
registerBasemapProtocols();

// Hexes smaller than this don't set the colour scale's range (see minVal/maxVal).
const SCALE_MIN_CUSTOMERS = 10;
// The demo tour's hot spot is at least this big, so its rate means something.
const HOT_CELL_MIN_CUSTOMERS = 25;

// The grain as the cells routes read it: anything but premise/customer/owner is customer.
const territoryGrain = (g: string): TerritoryGrain => (g === "premise" || g === "owner" ? g : "customer");

// The rail's filters as the territory's Filters: the same lists /cells and
// /points parse from filterStrings.
function territoryFilters(f: FilterState): TerritoryFilters {
  return stringsToTerritoryFilters(filterStrings(f));
}

// ────────────────────────────────────────────────────────────────────
// ExplorerMap — the Explorer geographic command center
// ────────────────────────────────────────────────────────────────────

// A fly-to + select request handed in from the top-bar customer search (or
// the profile drawer's "Show all locations" action). `points`, when present
// with >1 entry, fits the camera to every premise instead of flying to the
// single primary lat/lon — used by multi-site customers.
export interface MapFocusRequest {
  // Optional: omitted by the Owner inspector's "light up portfolio" action,
  // which has many sites and no single account to open a drill for.
  account?: string;
  // Set by the profile drawer's location switcher: sync the map to a specific
  // premise — fly to it and ring it — WITHOUT dropping the current cohort/genie
  // context (a lighter path than the search/show-all-locations reframe).
  premiseNumber?: string;
  lat: number;
  lon: number;
  ts: number;
  points?: { lat: number; lon: number }[];
}


export function ExplorerMap(props: {
  onJumpToSubject: (subject: InspectorSubject) => void;
  focus?: MapFocusRequest | null;
  // False while a different left-nav view is showing (Explorer stays mounted
  // — see App.tsx's is-hidden class). Drives a resize-on-return safety net;
  // see the ResizeObserver-in-onLoad effect below for why this is needed.
  visible?: boolean;
  // A saved group to load, from the My Focus Groups page (ts makes a repeat
  // request for the same group a new one).
  loadGroup?: { group: SavedFocusGroup; ts: number } | null;
  // A question to ask in Ask the Map, from a Documentation example (ts as above).
  askRequest?: { question: string; ts: number } | null;
}) {
  return <MapErrorBoundary><ExplorerMapInner {...props} /></MapErrorBoundary>;
}

function ExplorerMapInner({ onJumpToSubject, focus, visible = true, loadGroup, askRequest }: {
  onJumpToSubject: (subject: InspectorSubject) => void;
  focus?: MapFocusRequest | null;
  visible?: boolean;
  loadGroup?: { group: SavedFocusGroup; ts: number } | null;
  askRequest?: { question: string; ts: number } | null;
}) {
  const mapRef = useRef<MapRef | null>(null);
  const unregisterCaptureRef = useRef<(() => void) | null>(null);
  useEffect(() => () => unregisterCaptureRef.current?.(), []);
  // `zoom` settles on move-end and gates data fetches; `liveZoom` tracks the
  // gesture in real time and drives only the dot cross-fade opacity (cheap —
  // a layer-level uniform, no attribute recompute). The density cloud's fade
  // is a native MapLibre zoom expression, so it needs no React state at all.
  const [zoom, setZoom] = useState(INITIAL_VIEW.zoom);
  const [liveZoom, setLiveZoom] = useState(INITIAL_VIEW.zoom);
  // Seeded from the known INITIAL_VIEW camera so the first warehouse request
  // dispatches immediately — the basemap style load does not gate the query.
  // onLoad (and onMoveEnd) update bounds with the real MapLibre bbox once ready.
  const [bounds, setBounds] = useState<Bounds>(() => initialBoundsFromView());
  const [layerId, setLayerId] = useState<string>("complaints_per_1k");
  // "" = all complaints; else a fact_customer_complaints.sub_category that
  // focuses the Complaint-volume layer on one theme.
  const [complaintTheme, setComplaintTheme] = useState<string>("");
  const [programId, setProgramId] = useState<string | null>(null);
  // Hex-density slider: an ABSOLUTE H3 resolution (5–9) the user pins, or null
  // to follow the per-zoom auto resolution. Absolute, so
  // every slider position maps to a distinct level — no clamping dead zone at
  // the extremes where auto was already near 5/9.
  const [hexResOverride, setHexResOverride] = useState<number | null>(null);
  const [selectedCell, setSelectedCell] = useState<string | null>(null);
  // An individual subject drilled into from the map (dot click) or any
  // customer list. Opens the inline drill-down panel — the executive stays in
  // the map context instead of bouncing to a separate customer workspace.
  // A literal map-dot click resolves to the Premise inspector by default
  // (the map's atom is the premise, not the customer);
  // list-row clicks (a customer picked by name, not by location) still
  // resolve straight to the Customer inspector via selectCustomer below.
  const [drillSubject, setDrillSubject] = useState<InspectorSubject | null>(null);
  // The full identity triple of whatever was drilled into — the source of truth
  // for (a) re-scoping when the grain toggle flips with a drill already open,
  // and (b) lighting EVERY premise of a multi-site customer (match on
  // customer_id, the only key that spans a customer's separate per-site
  // accounts). A map-dot click knows all three; a list-row select fills only
  // its own key (the rest resolve from loaded points as needed).
  type DrillAnchor = { accountNumber: string | null; premiseNumber: string | null; customerId: string | null };
  const [drillAnchor, setDrillAnchor] = useState<DrillAnchor | null>(null);
  const selectPremise = useCallback((premiseNumber: string) => {
    setDrillSubject({ kind: "premise", premiseNumber });
    setDrillAnchor({ accountNumber: null, premiseNumber, customerId: null });
  }, []);
  const selectCustomer = useCallback((accountNumber: string) => {
    setDrillSubject({ kind: "customer", accountNumber });
    setDrillAnchor({ accountNumber, premiseNumber: null, customerId: null });
  }, []);
  // Map-dot click: the point carries the full identity, so record it — this is
  // what makes a subsequent grain flip re-scope correctly and lets a customer
  // drill light all of that customer's loaded premises.
  const selectFromPoint = useCallback(
    (o: { account_number: string; premise_number: string; customer_id?: string }, g: Grain) => {
      setDrillAnchor({ accountNumber: o.account_number, premiseNumber: o.premise_number, customerId: o.customer_id ?? null });
      setDrillSubject(g === "premise"
        ? { kind: "premise", premiseNumber: o.premise_number }
        : { kind: "customer", accountNumber: o.account_number });
    }, []);
  const closeDrill = useCallback(() => { setDrillSubject(null); setDrillAnchor(null); }, []);
  // The map is always the zoom-tiered deck.gl view: a value choropleth (H3
  // hexagons) when zoomed out, refining into clickable customer dots as you
  // zoom in.
  // Customer slice — shared vocabulary with the customer filter rail. Applied
  // server-side (re-aggregates the cells / re-queries the points).
  const [filters, setFilters] = useState<FilterState>(emptyFilterState);
  // Debounced filters for warehouse queries: rapid filter toggles (e.g. checking
  // several classes in a row) are batched into one request rather than one per
  // click. Map navigation (bounds/resolution) changes remain immediate.
  const debouncedFilters = useDebounce(filters, 200);
  const debouncedFiltersRef = useRef(debouncedFilters);
  debouncedFiltersRef.current = debouncedFilters;
  const [focusPanelOpen, setFocusPanelOpen] = useState(false);
  const nActiveFilters = activeFilterCount(filters);
  // Human-readable listing of which dimensions are constrained, for the
  // top-bar filter chip's title (filterStrings already normalizes
  // unconstrained partition dims to "").
  const filterSummary = useMemo(() => {
    const s = filterStrings(filters);
    const parts: string[] = [];
    if (s.customerClasses) parts.push(s.customerClasses.split(",").join("/"));
    if (s.usageBands) parts.push(`${s.usageBands.split(",").join("/")} usage`);
    if (s.engagementTiers) parts.push(`${s.engagementTiers.split(",").join("/")} engagement`);
    if (s.issueFlags) parts.push(s.issueFlags.split(",").join(", "));
    return parts.join(" · ");
  }, [filters]);

  // Box / lasso selection over the visible customer dots (dots tier only).
  const [selectTool, setSelectTool] = useState<null | "box" | "lasso">(null);
  const [drawPts, setDrawPts] = useState<[number, number][]>([]);
  const [selectionPoly, setSelectionPoly] = useState<[number, number][] | null>(null);
  const drawingRef = useRef(false);
  // Whether the user dismissed the grain-spread note for the current session.
  const [spreadNoteDismissed, setSpreadNoteDismissed] = useState(false);

  const { setMapLayer, basemap, shownLayer, mapStyle } = useBasemapLayer();

  // ── The browser territory. Once it has
  // loaded, the layers come from the territory worker instead of the warehouse
  // routes (until then, or above the territory cap, they stay on the routes).
  // A committed cohort is a mask in the worker, computed from the
  // same definer /api/focus/set gets, so the map redraws at once while the
  // write runs; the rail still waits for the write. Program cells and the
  // live layer ignore the cohort.
  const { status: territoryStatus, client: territoryClient } = useTerritory();
  const complaintThemeRef = useRef("");
  const lastFocusPolyRef = useRef<[number, number][] | null>(null);
  const {
    sessionId,
    focusSummary,
    summaryVersion,
    currentFocusRef,
    undoSnapshot,
    focusLabel,
    focusVersion,
    focusPending,
    focusActive,
    lastCohortRef,
    localCohortId,
    territoryMap,
    serverMapAllowed,
    cohortTag,
    focusNote,
    setFocusNote,
    writeFocus,
    clearFocus,
    restoreFocus,
  } = useFocusSet({ territoryClient, selectionPoly, setSelectionPoly, setSelectedCell, debouncedFiltersRef, complaintThemeRef, lastFocusPolyRef });
  // Group analytics for the cohort — one source of truth for the headline count,
  // shared by the top context bar and the right-rail panel so both reveal it
  // together (see useGroupAnalytics).
  const { data: groupData, loading: groupLoading, current: groupDataCurrent } = useGroupAnalytics(
    sessionId, focusActive, focusVersion, focusPending, filters,
    layerId === "complaints_per_1k" ? complaintTheme : "",
  );

  // Turn the current attribute filters into the focus cohort (territory-wide,
  // resolved server-side from the same predicate the map uses).
  const applyFiltersAsFocus = useCallback(() => {
    const n = activeFilterCount(filters);
    writeFocus({ filters: filterStrings(filters) }, `${n} attribute${n === 1 ? "" : "s"}`, undefined,
      { kind: "filters", filters: territoryFilters(filters) });
  }, [writeFocus, filters]);

  // ── Saved focus groups. A group is the definer that built its cohort,
  // run again on load (so its members are the current ones); a drawn area is
  // its outline, drawn again over the current territory's dots.
  const { savedStateAvailable, focusGroups, activeLoadedGroup, groupNote, loadFocusGroup, savingGroup, setSavingGroupAt, setSavingGroup, currentSaveable, canSaveGroup, saveCurrentGroup, saveCurrentGroupAs } = useSavedFocusGroups({
    territoryClient, writeFocus, currentFocusRef, lastFocusPolyRef, focusActive, focusPending, focusVersion, summaryVersion, focusLabel, focusSummary, groupData, groupDataCurrent, setDrillSubject, setSelectionPoly, setDrawPts, setSelectedCell, setFocusPanelOpen, loadGroup,
  });

  // Ask the Map. A customer-set answer supersedes a single drilled subject or hex.
  const onCustomerSet = useCallback(() => { setDrillSubject(null); setSelectedCell(null); }, []);
  const { askInput, setAskInput, asking, askElapsed, genieTurns, chatOpen, setChatOpen, chatBodyRef, submitAsk, resetGenie } =
    useAskTheMap({ focusActive, sessionId, writeFocus, onCustomerSet, askRequest });

  // The most recent turn that matched a customer set drives the map dots + KPI
  // scope; analytical turns leave any prior dots in place.
  const genieCustomers = useMemo(() => {
    for (let i = genieTurns.length - 1; i >= 0; i--) {
      const c = genieTurns[i].customers;
      if (c && c.length > 0) return c;
    }
    return EMPTY_ROWS;
  }, [genieTurns]);
  const genieActive = genieCustomers.length > 0;

  const baseLayer = LAYERS.find((l) => l.id === layerId) || LAYERS[0];
  // Complaint-theme focus is a FILTER, not a recolor: the cells/dots/KPIs all
  // narrow to customers with that complaint (see effectiveComplaintTheme below).
  // The layer keeps coloring by complaints_per_1k; we just relabel to make the
  // active filter obvious.
  const layer = (layerId === "complaints_per_1k" && complaintTheme)
    ? {
        ...baseLayer,
        label: `${COMPLAINT_THEME_LABEL[complaintTheme] || "Theme"} complaints`,
        description: `Filtered to customers with “${COMPLAINT_THEME_LABEL[complaintTheme] || complaintTheme}” complaints — volume per 1,000 of those customers, last 90 days.`,
      }
    : baseLayer;
  // The theme filter only applies while the Complaint-volume layer (and its
  // Theme dropdown) is showing, so switching layers never leaves a hidden filter.
  const effectiveComplaintTheme = layerId === "complaints_per_1k" ? complaintTheme : "";
  // Read when a drawn area is committed (the dots it was drawn over).
  complaintThemeRef.current = effectiveComplaintTheme;
  // Hex density: when the user hasn't pinned a level, follow the per-zoom auto
  // resolution (the choropleth stays auto-granular as you zoom). Once they move
  // the slider, `hexResOverride` pins an absolute level so every slider position
  // is a distinct, live H3 resolution — no offset clamping. The "Auto" button
  // clears the pin to return to zoom-following.
  const resolution = hexResOverride ?? h3ResolutionForZoom(zoom);
  // Auto/Dots/Hexes — pins the representation at any zoom instead of the
  // automatic cross-fade. Genie answers and the live-outage layer own their
  // own rendering (buildGenieLayers/buildLiveLayers, and their own hex
  // choropleth), so the toggle is locked to "auto" while either is active.
  const [renderMode, setRenderMode] = useState<"auto" | "dots" | "hex">("auto");
  const renderModeLocked = genieActive || !!layer.isLiveOutage;
  const effectiveRenderMode = renderModeLocked ? "auto" : renderMode;
  // The master viewing grain — drives the headline count, dot selection
  // semantics (a click groups by this grain), and which inspector opens by
  // default. Promoted to the Explorer header so the user declares intent
  // up-front rather than discovering it mid-drill.
  const [grain, setGrain] = useState<Grain>("premise");
  // What the map shows, for a feedback submission's app_context.
  useFeedbackContext("map", {
    grain, layer: layerId, complaint_theme: complaintTheme || null, program: programId, render_mode: renderMode,
    // Sets don't survive JSON; send sorted arrays.
    filters: Object.fromEntries(Object.entries(filters).map(([k, v]) => [k, [...(v as Set<string>)].sort()])),
    selected_cell: selectedCell, drill: drillSubject, focus: focusLabel,
    camera: { zoom, bounds },
  });
  // Remembers the grain active before a snap-to-customer, so returning to a
  // premise-capable layer can restore it. null = no pending restore.
  const preSnapGrainRef = useRef<'premise' | 'customer' | null>(null);
  // Dots are meaningful (visible / selectable) once the cross-fade begins.
  // Uses settled `zoom` so toolbars don't flicker mid-gesture.
  const dotsVisible =
    effectiveRenderMode === "dots" ? true :
    effectiveRenderMode === "hex"  ? false :
    zoom >= DOTS_FADE_START;
  // Rounded live zoom for the dot-opacity cross-fade — 0.1-zoom granularity
  // keeps the fade smooth while limiting React re-renders during the gesture.
  const fadeZoom = Math.round(liveZoom * 10) / 10;
  // Layer-level opacity for the customer-dots deck layer — a cheap uniform,
  // so both the fade and a pinned mode cost nothing per frame (no per-point
  // attribute recompute).
  const dotOpacity = useMemo(() => {
    if (effectiveRenderMode === "dots") return 1;
    if (effectiveRenderMode === "hex") return 0;
    return dotOpacityForZoom(fadeZoom);
  }, [effectiveRenderMode, fadeZoom]);
  // Hex fill/line opacity, mirroring dotOpacity: pinned Dots hides the
  // choropleth entirely, pinned Hexes holds it at full strength at any zoom,
  // and Auto keeps today's zoom cross-fade.
  const hexFillOpacity = effectiveRenderMode === "dots" ? 0 : effectiveRenderMode === "hex" ? HEX_FILL_OPACITY_PINNED : HEX_FILL_OPACITY;
  const hexLineOpacity = effectiveRenderMode === "dots" ? 0 : effectiveRenderMode === "hex" ? HEX_LINE_OPACITY_PINNED : HEX_LINE_OPACITY;

  // ── Programs list (for the layer's program picker)
  const programs = usePrograms<ProgramRow>();

  // Default to a program when switching to a program layer.
  useEffect(() => {
    const programList = rows(programs.data);
    if (layer.needsProgram && !programId && programList.length > 0) {
      setProgramId(programList[0].program_id);
    }
  }, [layer.needsProgram, programId, programs.data]);

  // ── Choropleth cell aggregates. These run through warehouse-direct routes
  // (/api/genie/cells, /api/genie/program-cells) rather than AppKit's analytics
  // path: at fine H3 resolution a viewport holds 20k+ cells (several MB), which
  // the analytics SSE transport silently truncates at ~1 MB — so the finer
  // slider steps appeared to do nothing (the map kept the last coarse grid).
  // The custom routes have no such cap. Loading state here; the fetch effects
  // (just after baseCache/programCache below) write results into those caches.
  const [baseCellsLoading, setBaseCellsLoading] = useState(false);
  const [baseCellsError, setBaseCellsError] = useState<string | null>(null);
  // Bumping this forces the cells fetch to re-fire (user-triggered Retry after
  // a terminal error).
  const [cellsRetrySeq, setCellsRetrySeq] = useState(0);
  const [programCellsLoading, setProgramCellsLoading] = useState(false);
  const programCellsActive = layer.needsProgram && !!programId && !!bounds;

  // ── Active outages (live) layer state. Cells + dots come from warehouse-direct
  // routes (same cap reasoning as the base layer); incidents are few, so they
  // ride the analytics() SSE path. All only matter while the live layer shows.
  const liveActive = !!layer.isLiveOutage && !!bounds;
  const [activeCellsLoading, setActiveCellsLoading] = useState(false);
  const incidentsQuery = useC360Query<ActiveOutageIncidentRow>(
    "exec_active_outage_incidents", layer.isLiveOutage ? {} : null,
  );
  const activeIncidents = useMemo<ActiveOutageIncidentRow[]>(
    () => (layer.isLiveOutage ? rows(incidentsQuery.data) : []),
    [layer.isLiveOutage, incidentsQuery.data],
  );

  // ── Full service-territory extent (run once) — drives the "Service
  // territory" button so it fits the map to every customer in the dataset.
  const territoryQuery = useC360Query<TerritoryRow>("exec_territory_bounds", {});
  const territoryBounds = useMemo<Bounds | null>(() => {
    const r = rows(territoryQuery.data)[0];
    if (!r) return null;
    return { south: numOrZero(r.min_lat), north: numOrZero(r.max_lat), west: numOrZero(r.min_lon), east: numOrZero(r.max_lon) };
  }, [territoryQuery.data]);

  // ── Individual customer points — only fetched in "points" mode at the
  // "dots" tier, where the viewport is small enough to be bounded.
  // Viewport points for the "dots" tier. Loaded from the custom /api/genie/points
  // route, which hits the SQL warehouse directly — no AppKit 1 MB response cap,
  // so we render the full local population (not a top-N), up to a generous cap.
  // Fetch viewport points once zoomed in enough that the population is
  // bounded — slightly before the fade window so dots are ready to resolve in.
  // The live-outage layer renders its own (red) dots from a separate fetch, so
  // the normal customer-dot fetch is skipped there — otherwise every pan issued
  // a large /api/genie/points query whose rows are never rendered. Pinned
  // Dots mode forces the fetch at any zoom (that's the point of the pin);
  // this is also exactly the case where the viewport can hold the whole
  // territory, so it's paired with a uniform spatial sample below.
  const wantDots = effectiveRenderMode === "dots" || zoom >= POINTS_FETCH_ZOOM;
  const pointsActive = wantDots && !!bounds && !layer.isLiveOutage;
  // A forced wide-area density view (zoomed out further than points normally
  // load) needs a spatially uniform sample instead of the attention-ranked
  // top-N, or the dots would look like attention clusters, not population.
  // Tracked as its own boolean (not folded into pointsActive) so crossing
  // POINTS_FETCH_ZOOM while pinned to Dots re-fetches with the right sample
  // even though pointsActive stays true the whole time.
  const wantUniformSample = effectiveRenderMode === "dots" && zoom < POINTS_FETCH_ZOOM;
  const [pointsLoading, setPointsLoading] = useState(false);
  const [pointsError, setPointsError] = useState<string | null>(null);
  // The true in-viewport customer count (pre-cap) and whether /points had to
  // truncate to it — drives the "Showing X of Y" honesty pill below.
  const [pointsTotal, setPointsTotal] = useState(0);
  const [pointsSampled, setPointsSampled] = useState(false);
  // The selected program, for the dots' adoption flags and the program cells.
  const programRef = useMemo(() => {
    if (!layer.needsProgram || !programId) return undefined;
    // Eligibility needs the program's segment: wait for its reference row.
    const p = rows(programs.data).find((x) => x.program_id === programId);
    return p ? { program_id: programId, customer_segment: p.customer_segment ?? null } : undefined;
  }, [layer.needsProgram, programId, programs.data]);
  // Every in-view premise from the territory: no cap, no sampling.
  useTerritoryQuery<DotSet>({
    client: territoryClient,
    active: pointsActive && territoryMap,
    channel: "dots",
    kind: "dots",
    setError: setPointsError,
    // The cohort's mask only sets each dot's in_focus flag (dims the rest).
    request: () => ({
      query: { bounds: bounds!, resolution: 9, filters: territoryFilters(debouncedFilters), complaintTheme: effectiveComplaintTheme || undefined, cohort: localCohortId ?? undefined },
      program: programRef,
    }),
    onData: (d) => {
      setPointsCache({ dots: d, cohort: localCohortId !== null ? `L${localCohortId}` : "" });
      setPointsTotal(d.n);
      setPointsSampled(false);
    },
    deps: [pointsActive, territoryMap, localCohortId, bounds, debouncedFilters, programRef, effectiveComplaintTheme],
  });
  useViewportFetch<PointRow>({
    route: "/api/genie/points",
    tag: "points",
    active: pointsActive && serverMapAllowed,
    responseKey: "customers",
    setLoading: setPointsLoading,
    setError: setPointsError,
    body: () => {
      // When a program layer is active, ask for per-customer adoption flags
      // (is_enrolled / has_der) so the dots can be colored binary + compared
      // against the program's DER signal.
      const program_id = layer.needsProgram && programId ? programId : undefined;
      // Carry the session id only while a cohort is active, so each dot comes
      // back with its `in_focus` flag (server-side join — no id list crosses).
      const sid = focusActive ? sessionId : undefined;
      return {
        ...bounds, ...filterStrings(debouncedFilters), complaint_theme: effectiveComplaintTheme, program_id,
        sessionId: sid, limit: POINTS_LIMIT, sample: wantUniformSample ? "uniform" : "attention",
      };
    },
    onData: (rows) => setPointsCache({
      dots: pointDots(rows, { program: layer.needsProgram && programId ? programId : null, cohort: focusActive }),
      cohort: focusActive ? `S${focusVersion}` : "",
    }),
    onMeta: (data) => {
      setPointsTotal(typeof data.total === "number" ? data.total : 0);
      setPointsSampled(!!data.sampled);
    },
    // focusActive is deliberately NOT a dep (only read at dispatch, above):
    // writeFocus flips focusActive true OPTIMISTICALLY, before /api/focus/set has
    // written the session's rows. Triggering on it would fire a cohort-scoped
    // fetch against an unwritten focus set (empty/stale in_focus). focusVersion
    // bumps only on the /set ack, so it's the correct sole cohort-change trigger
    // for both commit and clear — keep focusActive out of this list.
    deps: [pointsActive, serverMapAllowed, wantUniformSample, bounds, debouncedFilters, layer.needsProgram, programId, effectiveComplaintTheme, sessionId, focusVersion],
  });

  // Hold the last successful query result so cells stay rendered while
  // the next query is in flight. Without this, every pan/zoom briefly
  // clears the map between params-change and data-arrival. We also
  // remember the *resolution* the cached cells were computed at — the
  // current `resolution` may have advanced since (the user kept
  // scrolling), and we want drill clicks to use the cell's true
  // resolution, not the latest.
  // `cohort`: the cohortTag the rows were computed for ("" = no cohort). Lets
  // us tell "cells on screen reflect the active cohort" from "cohort just
  // changed, still showing the previous fetch's rows" (see cohortCellsReady).
  type BaseCache = { rows: CellRow[]; resolution: number; cohort: string };
  type ProgramCache = { rows: ProgramCellRow[]; resolution: number; programId: string | null };

  const [baseCache, setBaseCache] = useState<BaseCache>({ rows: [], resolution, cohort: "" });
  const [programCache, setProgramCache] = useState<ProgramCache>({ rows: [], resolution, programId: null });
  // The cohortTag the dots were computed for — same "hold the last good
  // frame" pattern as BaseCache, so per-dot
  // `in_focus` dimming doesn't apply until rows carrying it actually land
  // (see cohortPointsReady below).
  // The dots on screen as one binary bundle (map/dots.ts), from the territory
  // or from /api/genie/points.
  type PointsCache = { dots: DotSet; cohort: string };
  const [pointsCache, setPointsCache] = useState<PointsCache>({ dots: EMPTY_DOTS, cohort: "" });
  // Latest points, readable from stable callbacks (pivotSubject) without
  // widening their dep arrays. Resolves a pivot target's coords when the caller
  // didn't supply them.
  const pointsCacheRef = useRef(pointsCache);
  pointsCacheRef.current = pointsCache;
  const territoryClientRef = useRef(territoryClient);
  territoryClientRef.current = territoryClient;
  type ActiveCellCache = { rows: ActiveOutageCellRow[]; resolution: number };
  const [activeCellCache, setActiveCellCache] = useState<ActiveCellCache>({ rows: [], resolution });
  const [activeOutagePointsCache, setActiveOutagePointsCache] = useState<(ActiveOutagePointRow | TerritoryOutagePoint)[]>([]);

  // The drilled customer's customer_id, resolved from the anchor. When the
  // anchor was set from a map-dot click it's already known; when it came from a
  // list-row select (account_number only) we resolve it from the loaded points
  // by matching the account. customer_id is the ONLY key that spans a
  // multi-site customer's separate per-site accounts, so the highlight below
  // keys on it to light every premise (not just the clicked one).
  const drillCustomerId = useMemo<string | null>(() => {
    if (drillSubject?.kind !== "customer") return null;
    if (drillAnchor?.customerId) return drillAnchor.customerId;
    const acct = drillAnchor?.accountNumber ?? drillSubject.accountNumber;
    const hit = pointsCache.dots.points?.find((p) => p.account_number === acct);
    return hit?.customer_id ?? null;
  }, [drillSubject, drillAnchor, pointsCache.dots]);

  // The drilled subject's territory rows, for territory dots (which carry no
  // string keys): the premise's row, or every row of the customer (customer_id
  // spans its per-site accounts; resolved from the account when the drill
  // came from a list). null until resolved, or without a territory.
  // account_number → customer_id, learned from territory dot clicks, so a
  // customer drill from a dot needs one /find, not three round trips.
  const knownCustomerRef = useRef(new globalThis.Map<string, string>());
  // What the drill lights, as one key: the effect re-resolves (and the halo
  // blanks) only when this changes, not on every anchor update.
  const drillKey = useMemo<string | null>(() => {
    if (!drillSubject || drillSubject.kind === "owner") return null;
    if (drillSubject.kind === "premise") return `premise_number:${drillSubject.premiseNumber}`;
    const acct = drillAnchor?.accountNumber ?? drillSubject.accountNumber;
    const cid = drillAnchor?.customerId ?? knownCustomerRef.current.get(acct);
    return cid ? `customer_id:${cid}` : `account_number:${acct}`;
  }, [drillSubject, drillAnchor?.accountNumber, drillAnchor?.customerId]);
  const [drillRows, setDrillRows] = useState<{ version: string; key: string; rows: Set<number> } | null>(null);
  useEffect(() => {
    const c = territoryClient;
    if (!c || !drillKey) { setDrillRows(null); return; }
    let cancelled = false;
    const i = drillKey.indexOf(":");
    const kind = drillKey.slice(0, i), value = drillKey.slice(i + 1);
    (async () => {
      let rows: number[];
      if (kind === "account_number") {
        // The customer behind the account, then every premise of it.
        const own = await c.find("account_number", value);
        const cid = own.length ? (await c.keys([own[0]])).customer_id[0] : null;
        rows = cid ? await c.find("customer_id", cid) : own;
      } else rows = await c.find(kind as "premise_number" | "customer_id", value);
      if (!cancelled) setDrillRows({ version: c.version, key: drillKey, rows: new Set(rows) });
    })().catch((e) => console.error("[territory] drill rows", e));
    return () => { cancelled = true; };
  }, [territoryClient, drillKey]);

  // True when `d` (a map point carrying account_number + premise_number) is
  // the drilled subject, whichever kind it is — the single place the
  // client-side identities get compared against the current drill subject.
  // Premise grain matches the one premise; Customer grain matches EVERY premise
  // sharing the customer_id (falling back to account_number only until the id
  // resolves), so a multi-site customer lights all of its dots.
  const isDrillMatch = useCallback((d: { account_number: string; premise_number?: string; customer_id?: string }): boolean => {
    if (!drillSubject) return false;
    if (drillSubject.kind === "premise") return d.premise_number === drillSubject.premiseNumber;
    // Unreachable: owner is never a drill subject — the "Property owner" line
    // routes to the full-profile drawer (setFullSubject), not drillSubject. The
    // branch is kept only to narrow the union.
    if (drillSubject.kind === "owner") return false;
    if (drillCustomerId && d.customer_id) return d.customer_id === drillCustomerId;
    return d.account_number === drillSubject.accountNumber;
  }, [drillSubject, drillCustomerId]);
  // Whether the drill's dots are known for this DotSet: always for /points
  // rows (matched by key), and for territory dots once /find has answered
  // for this drill and build. Until then (or if it fails) nothing is dimmed.
  const drillReady = useCallback((d: DotSet): boolean =>
    !!d.points || (!!drillRows && drillRows.key === drillKey && drillRows.version === d.version),
  [drillRows, drillKey]);
  // isDrillMatch for dot k of a DotSet: by row for territory dots, by key for
  // /points rows.
  const isDrillDot = useCallback((d: DotSet, k: number): boolean => {
    if (!drillSubject) return false;
    if (d.points) return isDrillMatch(d.points[k]);
    return !!d.rows && drillRows?.version === d.version && drillRows.key === drillKey && drillRows.rows.has(d.rows[k]);
  }, [drillSubject, isDrillMatch, drillRows, drillKey]);

  // Grain toggle re-scopes an OPEN drill (user expectation: flip to Customer →
  // the whole customer lights up and the rail switches to the customer card;
  // flip back to Premise → return to the originally-clicked location). Keyed
  // off the anchor so the two views stay two facets of one selection rather
  // than resetting. No anchor (nothing drilled) → the toggle only affects
  // counts and the NEXT click, as before.
  useEffect(() => {
    if (!drillAnchor) return;
    setDrillSubject((cur) => {
      if (!cur) return cur;
      if (grain === "premise") {
        if (!drillAnchor.premiseNumber || cur.kind === "premise") return cur;
        return { kind: "premise", premiseNumber: drillAnchor.premiseNumber };
      }
      // grain === "customer"
      if (!drillAnchor.accountNumber || cur.kind === "customer") return cur;
      return { kind: "customer", accountNumber: drillAnchor.accountNumber };
    });
    // grain is the trigger; drillAnchor is read but must not re-fire this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grain]);

  // Rail pivot (the premise ↔ customer chip, or the multi-site premise picker):
  // switching the subject in the rail is the mirror image of flipping the grain
  // toggle, so it must move the master grain WITH it — the header selector then
  // reflects whatever entity the rail is now showing. We update the anchor to
  // the pivot target first (a picker-chosen premise can differ from the
  // originally-clicked one), so the grain-flip effect above resolves to the same
  // subject and leaves this selection intact rather than clobbering it.
  const pivotSubject = useCallback((s: InspectorSubject) => {
    if (s.kind === "premise") {
      setDrillAnchor((a) => ({ accountNumber: a?.accountNumber ?? null, premiseNumber: s.premiseNumber, customerId: a?.customerId ?? null }));
      setGrain("premise");
      // Fly the camera to the picked location. A pivot to a specific premise
      // (e.g. the multi-site picker's "other" home) is a jump to a place, and
      // that place is often off-screen — so re-centre, don't just swap the rail
      // card. The blue drill halo then rings it once its dot loads at the new
      // viewport. Coords come from the caller (roster) or, failing that, the
      // loaded points.
      const m = mapRef.current;
      if (m) {
        let lat: number | null | undefined = s.lat;
        let lon: number | null | undefined = s.lon;
        const fly = (la: number | null | undefined, lo: number | null | undefined) => {
          if (la != null && lo != null && Number.isFinite(la) && Number.isFinite(lo)) {
            m.flyTo({ center: [lo, la], zoom: Math.max(m.getZoom(), 13.5), duration: 900 });
          }
        };
        if (lat == null || lon == null) {
          const hit = pointsCacheRef.current.dots.points?.find((p) => p.premise_number === s.premiseNumber);
          if (hit) { lat = numOrZero(hit.latitude); lon = numOrZero(hit.longitude); }
        }
        const c = territoryClientRef.current;
        if ((lat == null || lon == null) && c) {
          // A territory has every premise: look the premise's row up, then its position.
          c.find("premise_number", s.premiseNumber)
            .then(async (rws) => {
              if (!rws.length) return;
              const o = await c.query<Float64Array>("positions", "positions", { bounds: { south: 0, north: 0, west: 0, east: 0 }, resolution: 9 }, { rows: [rws[0]] });
              if (!o.superseded) fly(o.result[1], o.result[0]);
            })
            .catch((e) => console.error("[territory] pivot position", e));
        } else fly(lat, lon);
      }
    } else if (s.kind === "customer") {
      setDrillAnchor((a) => ({ accountNumber: s.accountNumber, premiseNumber: a?.premiseNumber ?? null, customerId: a?.customerId ?? null }));
      setGrain("customer");
    }
    // owner isn't a grain — the toggle only spans premise/customer, so leave it.
    setDrillSubject(s);
  }, []);

  // True once the cells actually on screen were fetched for the *current*
  // cohort — false during the round-trip after a cohort change, when the
  // GeoJSON is still the previous (territory) cell set. Cohort-only visuals
  // (outline/dim) must wait for this, or they flash across the stale cells.
  // A territory mask is ready as soon as its cells are; the warehouse join
  // only once the write has landed.
  const cohortCellsReady =
    focusActive && (localCohortId !== null || !focusPending) && baseCache.cohort === cohortTag;

  // Same guard for the dots layer: true once the on-screen points were
  // fetched for the current cohort (carry a real `in_focus` flag). Until
  // then, per-dot cohort dimming must not apply — see the `lit` computation
  // in the customer-dots layer below.
  const cohortPointsReady =
    focusActive && (localCohortId !== null || !focusPending) && pointsCache.cohort === cohortTag;

  // All-ready barrier: the authoritative count and extent (shown in the focus
  // panel) are only revealed once BOTH the map layers AND the summary have
  // landed for the current version — so count, dot recolor, and rail headline
  // flip as one change, not three separate pops.
  // summaryVersion === focusVersion means the authoritative summary arrived.
  const cohortReady =
    cohortCellsReady && cohortPointsReady && summaryVersion === focusVersion;

  // Hex-tier reveal barrier. In the hex tier, points are never fetched
  // (pointsActive is false when zoomed out), so cohortPointsReady is always false
  // and cohortReady never fires. Use this instead to gate the blank-then-reveal.
  // True once BOTH the cohort-scoped cells AND the authoritative summary have landed.
  // A territory mask doesn't wait for the summary: the map updates at once.
  const cohortRevealReady = cohortCellsReady && (localCohortId !== null || summaryVersion === focusVersion);
  // While a cohort is active but cells+summary haven't revealed yet, blank the
  // choropleth so the old territory hexes vanish immediately on commit. The
  // cells-selected outline (driven by selectedCell on the same source) still
  // renders from the old geojson because we zero opacity on cells-fill/cells-line
  // rather than replacing the source — see the Layer paint below.
  //
  // Hex tier ONLY: blank-then-reveal is a choropleth behavior. In
  // the dots tier the reveal is governed by cohortReady (which includes points),
  // so gating to !dotsVisible keeps a dots-tier box/commit from flashing the hex
  // "Updating…" cue and from blanking cells the dots view doesn't even show.
  //
  // A box/lasso region (selectionPoly present) is excluded too: the drawn hexes
  // are already traced by the blue selection outline (cells-selected-multi), so
  // blanking every fill underneath reads as a jarring colors-vanish-then-pop
  // flicker. Holding the current fill lets the cohort-scoped cells cross-fade in
  // place when they land. A single hex CLICK (selectedCell, no poly) keeps the
  // original blank-then-reveal so the territory clearly gives way to the cell.
  const cellsRevealPending = !dotsVisible && focusActive && !cohortRevealReady && !selectionPoly;

  // Base choropleth cells, warehouse-direct (no 1 MB cap). We capture the
  // resolution/programId at request time and store it alongside the rows so
  // drill clicks use the grid that's actually on screen, not the latest.
  // The live-outage layer paints its own choropleth (active-outage cells), so
  // the base cells aren't rendered there — `active` is false and we skip it.
  // `resolution` is snapshotted at dispatch (see useViewportFetch) so drill
  // clicks use the grid actually on screen, not the latest as you keep scrolling.
  // From the territory with no cohort or the cohort's mask (see territoryMap).
  useTerritoryQuery<{ cells: CellRow[] }>({
    client: territoryClient,
    active: !!bounds && !layer.isLiveOutage && territoryMap,
    channel: "cells",
    kind: "cells",
    setError: setBaseCellsError,
    request: () => ({
      query: { bounds: bounds!, resolution, filters: territoryFilters(debouncedFilters), complaintTheme: effectiveComplaintTheme || undefined, grain: territoryGrain(grain), cohort: localCohortId ?? undefined },
    }),
    onData: (r) => setBaseCache({ rows: r.cells, resolution, cohort: localCohortId !== null ? `L${localCohortId}` : "" }),
    deps: [bounds, resolution, debouncedFilters, effectiveComplaintTheme, layer.isLiveOutage, territoryMap, localCohortId, cellsRetrySeq, grain],
  });
  useViewportFetch<CellRow>({
    route: "/api/genie/cells",
    tag: "cells",
    active: !!bounds && !layer.isLiveOutage && serverMapAllowed,
    responseKey: "cells",
    setLoading: setBaseCellsLoading,
    setError: setBaseCellsError,
    // Scope the choropleth to the cohort when a focus group is active, so
    // the cells recolor to cohort-only aggregates the instant the cohort
    // changes — no pan/zoom (or a click that clears the focus)
    // required. Cells with no cohort members fall through the existing
    // low-n gray guard (MIN_CUSTOMERS_FOR_COLOR) and go transparent.
    body: () => ({
      resolution, ...bounds, ...filterStrings(debouncedFilters), complaint_theme: effectiveComplaintTheme,
      sessionId: focusActive ? sessionId : undefined,
      grain,
    }),
    onData: (rows) => setBaseCache({
      rows,
      resolution,
      cohort: focusActive ? `S${focusVersion}` : "",
    }),
    // focusActive intentionally omitted (read at dispatch via the body's
    // `sessionId: focusActive ? …`). It flips true OPTIMISTICALLY in writeFocus
    // before /api/focus/set writes the session rows; keying the fetch on it would
    // race the write and return 0 cohort cells, emptying baseCache → a "Loading
    // map…" flash (visible over dots too, since that cue isn't dots-gated) and a
    // blank-hex gap. focusVersion bumps only on the /set ack, so it alone drives
    // both the commit and clear refetches at the right time.
    deps: [bounds, resolution, debouncedFilters, effectiveComplaintTheme, layer.isLiveOutage, serverMapAllowed, sessionId, focusVersion, cellsRetrySeq, grain],
  });

  // Program-layer cells, same cap-free path. Only fires when a program layer
  // is active with a selected program.
  // resolution + programId snapshotted at dispatch (see useViewportFetch), so
  // the cache records the grid/program the rows were actually computed for.
  // Program cells ignore the cohort, so they come from the territory whenever it's loaded.
  useTerritoryQuery<ProgramCellRow[]>({
    client: territoryClient,
    active: !!programCellsActive && !!programRef,
    channel: "program-cells",
    kind: "programCells",
    request: () => ({ query: { bounds: bounds!, resolution, filters: territoryFilters(debouncedFilters), grain: territoryGrain(grain) }, program: programRef }),
    onData: (r) => setProgramCache({ rows: r, resolution, programId }),
    deps: [programCellsActive, bounds, programRef, resolution, debouncedFilters, grain],
  });
  useViewportFetch<ProgramCellRow>({
    route: "/api/genie/program-cells",
    tag: "program-cells",
    active: !!programCellsActive && !territoryClient,
    responseKey: "cells",
    setLoading: setProgramCellsLoading,
    body: () => ({ program_id: programId, resolution, ...bounds, ...filterStrings(debouncedFilters), grain }),
    onData: (rows) => setProgramCache({ rows, resolution, programId }),
    deps: [programCellsActive, !territoryClient, bounds, programId, resolution, debouncedFilters, grain],
  });

  // Active-outage "% currently out" cells, warehouse-direct. Only while the
  // live layer is active.
  // The live layer ignores filters and the cohort: from the territory whenever it's loaded.
  useTerritoryQuery<ActiveOutageCellRow[]>({
    client: territoryClient,
    active: liveActive,
    channel: "active-outage-cells",
    kind: "activeOutageCells",
    request: () => ({ query: { bounds: bounds!, resolution } }),
    onData: (r) => setActiveCellCache({ rows: r, resolution }),
    deps: [liveActive, bounds, resolution],
  });
  useViewportFetch<ActiveOutageCellRow>({
    route: "/api/genie/active-outage-cells",
    tag: "active-outage-cells",
    active: liveActive && !territoryClient,
    responseKey: "cells",
    setLoading: setActiveCellsLoading,
    body: () => ({ resolution, ...bounds }),
    onData: (rows) => setActiveCellCache({ rows, resolution }),
    deps: [liveActive, !territoryClient, bounds, resolution],
  });

  // Currently-out customer dots for the viewport (live layer, dots tier).
  useTerritoryQuery<TerritoryOutagePoint[]>({
    client: territoryClient,
    active: liveActive && zoom >= POINTS_FETCH_ZOOM,
    channel: "active-outage-points",
    kind: "outagePoints",
    request: () => ({ query: { bounds: bounds!, resolution } }),
    onData: (r) => setActiveOutagePointsCache(r),
    deps: [liveActive, bounds, zoom],
  });
  useViewportFetch<ActiveOutagePointRow>({
    route: "/api/genie/active-outage-points",
    tag: "active-outage-points",
    active: liveActive && zoom >= POINTS_FETCH_ZOOM && !territoryClient,
    responseKey: "points",
    body: () => ({ ...bounds }),
    onData: (rows) => setActiveOutagePointsCache(rows),
    deps: [liveActive, !territoryClient, bounds, zoom],
  });

  // Cold-warehouse toast for the warehouse-direct map routes above (the
  // analytics queries publish their own).
  useWarehouseStatusWhile(baseCellsLoading || pointsLoading || programCellsLoading || activeCellsLoading, "map");


  // The cells visible on the map may be from a different resolution
  // than the current zoom (during the gap between zooming and the new
  // query returning). Clear the selection in that case to avoid a
  // stale highlight on a cell that no longer exists.
  useEffect(() => {
    setSelectedCell(null);
  }, [baseCache.resolution, programCache.resolution, activeCellCache.resolution]);

  // ── Dev instrumentation ───────────────────────────────────────────────────
  // First cells rendered (base layer, first time rows arrive from empty).
  const firstCellsRenderedRef = useRef(false);
  useEffect(() => {
    if (!firstCellsRenderedRef.current && baseCache.rows.length > 0) {
      firstCellsRenderedRef.current = true;
      perfMark("c360:cells:first-rendered");
      perfMeasure("c360:cells:first-rendered", "c360:app-shell-interactive");
      if (import.meta.env.DEV) console.info("[c360 perf] First cells rendered");
    }
  }, [baseCache.rows.length]);

  // Warm layer change (any change after first cells rendered).
  const prevLayerId = useRef(layerId);
  useEffect(() => {
    if (firstCellsRenderedRef.current && layerId !== prevLayerId.current) {
      prevLayerId.current = layerId;
      perfMark("c360:warm-layer-change");
    }
  }, [layerId]);

  // Warm filter change (debounced filter settles to a new value after first render).
  const prevDebouncedFilters = useRef(debouncedFilters);
  useEffect(() => {
    if (firstCellsRenderedRef.current && debouncedFilters !== prevDebouncedFilters.current) {
      prevDebouncedFilters.current = debouncedFilters;
      perfMark("c360:warm-filter-change");
    }
  }, [debouncedFilters]);

  const baseGeojson = useMemo(() => cellsToGeoJSON(baseCache.rows), [baseCache.rows]);
  const programGeojson = useMemo(() => cellsToGeoJSON(programCache.rows), [programCache.rows]);
  const activeOutageGeojson = useMemo(() => cellsToGeoJSON(activeCellCache.rows), [activeCellCache.rows]);

  // Which cell family backs the active layer. One place to pick the geojson,
  // the raw aggregate rows, and the resolution those cells were computed at,
  // instead of repeating the isLiveOutage / needsProgram ternary at each site.
  const layerData: { geojson: ReturnType<typeof cellsToGeoJSON>; rows: any[]; resolution: number } =
    layer.isLiveOutage ? { geojson: activeOutageGeojson, rows: activeCellCache.rows, resolution: activeCellCache.resolution }
    : layer.needsProgram ? { geojson: programGeojson, rows: programCache.rows, resolution: programCache.resolution }
    : { geojson: baseGeojson, rows: baseCache.rows, resolution: baseCache.resolution };

  const geojson = layerData.geojson;
  // The focus footprint as polygons (cohort cells at the current resolution).
  // Effective resolution for drill clicks = resolution of the cells
  // currently on screen (cache), NOT the live zoom-derived value.
  const effectiveResolution = layerData.resolution;

  // The aggregate rows that drive both the choropleth and the deck.gl
  // heatmap/hex tiers. Base and program rows both carry h3_index +
  // n_customers + the active numeric property, so the layers treat them
  // uniformly through `layer.property`.
  const activeRows: any[] = layerData.rows;

  // Zoom changed the target H3 resolution and the finer/coarser grid hasn't
  // arrived yet, so the hexes on screen are the wrong size and about to swap.
  // We surface a centered "Updating…" cue while that fetch is in flight — the
  // grid otherwise sits unchanged for a second, then snaps, which reads as a
  // jarring after-the-fact jump. NOTE: feedback is additive DOM only; we do not
  // touch the hex layer's paint or interactivity (doing so breaks click-drill).
  // Hex tier ONLY (!dotsVisible): once dots carry the view the choropleth is
  // faded out, so its background re-resolve should never flash the centered cue
  // — a box/lasso commit over dots already renders correctly and only the rail
  // is fetching (cellsRevealPending is likewise gated to the hex tier below).
  const gridResChanging =
    !dotsVisible &&
    (baseCellsLoading || (layer.needsProgram && programCellsLoading) || (layer.isLiveOutage && activeCellsLoading)) &&
    activeRows.length > 0 &&
    effectiveResolution !== resolution;

  // Dynamic min/max for numeric layers so the gradient always covers the
  // actual data range. Computed from the rows so both the grid paint
  // expression and the deck color ramp share one scale. Categorical n/a.
  // Hexes under SCALE_MIN_CUSTOMERS don't set the top of the range: one
  // premise with one complaint is 1,000 per 1K, which pushed every real hex
  // (under ~200) into the bottom fifth of the ramp, so the whole map read
  // green. They're still painted, clamped to the top colour. The bottom comes
  // from every hex, so a 0 is never drawn as a higher value. All rows set the
  // top when none are that big.
  const { minVal, maxVal, maxClamped } = useMemo(() => {
    if (layer.kind === "categorical") return { minVal: 0, maxVal: 1, maxClamped: false };
    const big = activeRows.filter((r) => numOrZero(r.n_customers) >= SCALE_MIN_CUSTOMERS);
    const scaleRows = big.length > 0 ? big : activeRows;
    let mn = Infinity, mx = -Infinity, allMx = -Infinity;
    for (const r of scaleRows) {
      const v = numOrZero(r[layer.property]);
      if (Number.isFinite(v) && v > mx) mx = v;
    }
    for (const r of activeRows) {
      const v = numOrZero(r[layer.property]);
      if (Number.isFinite(v)) { if (v < mn) mn = v; if (v > allMx) allMx = v; }
    }
    if (!Number.isFinite(mn) || !Number.isFinite(mx)) return { minVal: 0, maxVal: 1, maxClamped: false };
    if (mn === mx) return { minVal: mn, maxVal: mn + 1, maxClamped: allMx > mn + 1 };
    return { minVal: mn, maxVal: mx, maxClamped: allMx > mx };
  }, [activeRows, layer]);

  // For complaint volume at premise grain: percent of complaints in the current
  // viewport that couldn't be pinned to a specific premise (for legend footnote).
  const unmappedPct = useMemo(() => {
    if (layerId !== "complaints_per_1k" || grain !== "premise" || baseCache.rows.length === 0) return 0;
    const pinned   = baseCache.rows.reduce((s, r) => s + (r.sum_complaints_90d ?? 0), 0);
    const unmapped = baseCache.rows.reduce((s, r) => s + (r.n_complaints_unmapped ?? 0), 0);
    const total = pinned + unmapped;
    return total > 0 ? Math.round(100 * unmapped / total) : 0;
  }, [layerId, grain, baseCache.rows]);

  // The zoomed-out view is the value choropleth (`cells-fill`, painted by
  // `fillColor` below): each H3 hexagon shaded by its ACTUAL metric value on
  // the fixed legend scale, refining res5→res9 as you zoom. A hex's color is
  // its value and never shifts with zoom — so there's no incoherent recolor,
  // no density blob, no polka-dot lattice. The cells fade out (HEX_*_OPACITY)
  // as the customer dots fade in. No per-frame React state needed.

  // Dots inside the committed selection shape: a mask over (and the indexes
  // into) the DotSet on screen.
  const selectedDots = useMemo(() => {
    if (!selectionPoly || selectionPoly.length < 3) return null;
    const d = pointsCache.dots;
    let w = Infinity, e = -Infinity, so = Infinity, no = -Infinity;
    for (const [x, y] of selectionPoly) { w = Math.min(w, x); e = Math.max(e, x); so = Math.min(so, y); no = Math.max(no, y); }
    const mask = new Uint8Array(d.n);
    const idx: number[] = [];
    const pos = d.positions;
    for (let k = 0; k < d.n; k++) {
      const x = pos[2 * k], y = pos[2 * k + 1];
      if (x < w || x > e || y < so || y > no) continue;
      if (pointInPolygon(x, y, selectionPoly)) { mask[k] = 1; idx.push(k); }
    }
    return { dots: d, mask, idx };
  }, [selectionPoly, pointsCache.dots]);

  // Zoomed-out, the same box/lasso selects the HEXES that overlap the shape
  // (dots aren't loaded yet). Overlap-inclusive: any hex touching the shape
  // boundary is included, not just hexes whose centroid is inside.
  const selectedHexes = useMemo(() => {
    if (dotsVisible || !selectionPoly || selectionPoly.length < 3) return [] as CellRow[];
    return baseCache.rows.filter((r) => {
      // cellToBoundary returns [lat,lng]; the selection ring is [lng,lat] — flip.
      const ring = cellToBoundary(String(r.h3_index)).map(([lat, lng]) => [lng, lat]) as [number, number][];
      return polygonsIntersect(ring, selectionPoly);
    });
  }, [dotsVisible, selectionPoly, baseCache.rows]);
  const selectedHexIds = useMemo(() => selectedHexes.map((r) => r.h3_index), [selectedHexes]);

  // Grain-following spread detection: after a hex/box commit under Customer
  // grain, the cohort may light hexes beyond the drawn area because premise_id is
  // NULL, so every hex holding any premise of the cohort's customers is lit.
  // Detect this by comparing the number of colored cohort cells on screen against
  // how many cells were in the drawn selection.
  const cohortCellsShown = useMemo(() =>
    baseCache.rows.filter((r) => numOrZero(r.n_customers) >= MIN_CUSTOMERS_FOR_COLOR).length,
  [baseCache.rows]);
  const selectionSpreadAcrossHexes =
    grain === "customer" && cohortCellsReady &&
    cohortCellsShown > (selectedCell ? 1 : selectedHexIds.length);

  // Reset dismiss flag whenever the spread condition disappears (grain flip, clear).
  useEffect(() => {
    if (!selectionSpreadAcrossHexes) setSpreadNoteDismissed(false);
  }, [selectionSpreadAcrossHexes]);

  // A committed box/lasso becomes a cohort definer, split by tier: over dots,
  // the exact account_numbers (resolved to customer_id server-side — no lossy
  // id round-trip); zoomed out, the highlighted hexes themselves (WYSIWYG —
  // the cohort is exactly what's outlined under the shape). Deduped by
  // polygon identity via a ref so it fires once per new selection, not on
  // every pan (which only re-derives selectedDots/selectedHexes, leaving
  // selectionPoly unchanged).
  useEffect(() => {
    // A note about the last drawn area goes with it.
    if (selectionPoly !== lastFocusPolyRef.current) setFocusNote(null);
    if (!selectionPoly) { lastFocusPolyRef.current = null; return; }
    if (selectionPoly === lastFocusPolyRef.current) return;
    lastFocusPolyRef.current = selectionPoly;
    if (dotsVisible) {
      // Grain-following, mirroring the hex branches: under Premise grain
      // the cohort is EXACTLY the drawn premises (send premise_number → the
      // server writes a real premise_id, so `in_focus` lights only those dots).
      // Under Customer grain, send account_number → the cohort spreads to every
      // premise of the drawn customers (premise_id NULL server-side), which is
      // the intended multi-site behavior. Using premise_number (never the
      // BIGINT premise_id) keeps the client on the string identity throughout.
      const commit = (premiseNumbers: (string | null)[], accountNumbers: (string | null)[]) => {
        if (!cohortSpreads("rows", grain)) {
          const prems = Array.from(new Set(premiseNumbers.filter((x): x is string => !!x)));
          if (prems.length > 0) {
            writeFocus({ premiseNumbers: prems, grain }, "Drawn area", prems.length);
          }
        } else {
          const accts = accountNumbers.filter((x): x is string => !!x);
          if (accts.length > 0) {
            // Count distinct premises (premise_number) for the optimistic display.
            const approxLocations = new Set(premiseNumbers).size;
            writeFocus({ accountNumbers: accts, grain }, "Drawn area", approxLocations);
          }
        }
      };
      const sel = selectedDots;
      if (!sel || sel.idx.length === 0) return;
      const d = sel.dots;
      // The warehouse path sends keys (accounts when the cohort spreads, else
      // premises), and /focus/set takes at most this many.
      const keyCount = d.points
        ? new Set(sel.idx.map((k) => (cohortSpreads("rows", grain) ? d.points![k].account_number : d.points![k].premise_number))).size
        : 0;
      if (d.points && keyCount > FOCUS_EXPLICIT_ID_CAP) {
        setFocusNote(`This area holds ${fmtNum(keyCount)} ${cohortSpreads("rows", grain) ? "accounts" : "premises"}; a focus group drawn here takes up to ${fmtNum(FOCUS_EXPLICIT_ID_CAP)}. Zoom in or draw a smaller area.`);
      } else if (d.points) {
        commit(sel.idx.map((k) => d.points![k].premise_number), sel.idx.map((k) => d.points![k].account_number));
      } else if (d.rows) {
        // Territory dots: the drawn rows are the cohort. The worker masks
        // them at once; /focus/set gets them as a bitset (no keys, no cap).
        // Rows drawn on another build than the worker's would mask the wrong
        // premises: the dots refresh with the new build, so draw again then.
        if (!territoryClient || d.version !== territoryClient.version) { setFocusNote("The map data just changed. Draw the area again."); return; }
        const rowsDrawn = Uint32Array.from(sel.idx, (k) => d.rows![k]);
        writeFocus(
          { rows: bitsToBase64(rowsToBits(rowsDrawn, territoryClient.rows)), source_version: d.version, grain },
          "Drawn area", undefined,
          // Grain-following, as the keyed paths below: Premise grain pins the
          // drawn premises, any other grain spreads to their customers' premises.
          { kind: "rows", rows: rowsDrawn, spread: cohortSpreads("rows", grain) },
        );
      }
    } else {
      const cells = selectedHexIds;
      if (cells.length > 0) {
        // numOrZero(): the warehouse-direct /cells route returns n_customers as a
        // JSON string, so a bare `s + r.n_customers` string-concatenates
        // ("0"+"5" → "05") and yields a garbage provisional count. Coerce first.
        const approxLocations = selectedHexes.reduce((s, r) => s + numOrZero(r.n_customers), 0);
        // Send grain so the server can implement grain-following spread.
        writeFocus({ hexes: cells, hexRes: effectiveResolution, grain }, cells.length === 1 ? "This hex" : `${cells.length} hexes`, approxLocations || undefined,
          { kind: "hexes", resolution: effectiveResolution, cells, spread: cohortSpreads("hexes", grain) });
      }
    }
    // selectedDots/selectedHexIds/writeFocus intentionally omitted: keying
    // on the polygon identity is what scopes this to a fresh selection commit;
    // selectedHexIds/effectiveResolution/grain are read at commit time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionPoly, dotsVisible]);

  // ── Context-bar scope. There's one scope now: the focus group (a chosen
  // cohort, or the whole territory by default). The viewport is just navigation.
  const scope: { label: string; kind: "viewport" | "selection" } =
    focusActive ? { label: focusLabel || "Focus group", kind: "selection" }
    : { label: "Service territory", kind: "viewport" };


  // ── Program-adoption lens ─────────────────────────────────────────
  // Active when a program layer + a program is picked (and not showing a Genie
  // answer). Dots are then colored binary by adoption status rather than by the
  // attention gradient. derComparison turns on the enrolled-vs-detected
  // discrepancy categories — driven by whether the PROGRAM targets a DER signal
  // (e.g. an EV program), NOT by whether the current viewport happens to hold a
  // detected customer. Otherwise the lens would silently collapse to plain
  // binary whenever you zoomed into a sparse area with no EVs in frame.
  const programMode = !!(layer.needsProgram && programId) && !genieActive;
  // Live-outage mode owns its own dot + incident rendering (red out-dots +
  // open-incident markers), so the normal dot/attention machinery is bypassed.
  const liveMode = !!layer.isLiveOutage && !genieActive;
  const derLabel = useMemo(() => {
    if (!programMode) return null;
    const p = rows(programs.data).find((x) => x.program_id === programId);
    return derLabelForProgram(p?.program_name, programId || undefined);
  }, [programMode, programs.data, programId]);
  const derComparison = programMode && derLabel != null;

  // Passed to the group inspector so it shows the Program section (funnel,
  // trend, recommended targets) for the active lens. Null = no program lens.
  const programLens = useMemo(
    () => (programMode && programId ? { programId, derLabel } : null),
    [programMode, programId, derLabel],
  );

  // Dot coloring follows the active lens: each dot is shaded by the customer's
  // own value for the layer metric (complaints, outage minutes). Falls back to
  // the composite attention_score for layers without a per-customer field.
  // Program mode owns its own (adoption) coloring, so dotMetric is null there.
  // At premise grain the complaint dots show the complaints pinned to that
  // premise (what its Premise inspector lists), not the customer's total.
  const dotMetric = useMemo(() => {
    if (programMode) return null;
    const m = layer.dotMetric ?? null;
    if (m && grain === "premise" && m.field === "recent_complaint_count_90d") {
      return { ...m, field: "premise_complaint_count_90d", label: "Complaints at this premise" };
    }
    return m;
  }, [programMode, layer, grain]);
  const dotField = (dotMetric?.field ?? "attention_score") as keyof PointRow;
  const dotReversed = dotMetric?.reversed ?? false;
  const dotScale = useMemo(() => {
    let mn = Infinity, mx = -Infinity;
    if (genieActive) {
      for (const p of genieCustomers) { const v = numOrZero(p[dotField] as number); if (v < mn) mn = v; if (v > mx) mx = v; }
    } else {
      const a = pointsCache.dots.nums[dotField as DotNumField];
      for (let k = 0; k < a.length; k++) { const v = numOrZero(a[k]); if (v < mn) mn = v; if (v > mx) mx = v; }
    }
    if (!Number.isFinite(mn)) { mn = 0; mx = 1; }
    if (mn === mx) mx = mn + 1;
    return { min: mn, max: mx };
  }, [dotField, pointsCache.dots, genieActive, genieCustomers]);

  // Viewport tallies for the program legend: how the visible dots split across
  // adoption status. Only meaningful while dots are showing.
  const programCounts = useMemo(() => {
    let enrolledDetected = 0, detectedOnly = 0, enrolledOnly = 0, neither = 0;
    if (programMode) {
      const ds = pointsCache.dots;
      for (let k = 0; k < ds.n; k++) {
        const e = dotFlag(ds, "is_enrolled", k), d = dotFlag(ds, "has_der", k);
        if (e && d) enrolledDetected++;
        else if (d) detectedOnly++;
        else if (e) enrolledOnly++;
        else neither++;
      }
    }
    return { enrolledDetected, detectedOnly, enrolledOnly, neither };
  }, [programMode, pointsCache.dots]);

  // Per-dot colour and radius as binary attributes (no per-dot objects): the
  // same rules the layer's accessors applied per PointRow.
  const dotAttrs = useMemo(() => {
    const ds = pointsCache.dots;
    const sel = selectedDots && selectedDots.dots === ds && selectedDots.idx.length > 0 ? selectedDots.mask : null;
    const { colors, radii } = dotPaint(ds, {
      field: dotField as DotNumField, min: dotScale.min, max: dotScale.max,
      color: (v) => colorForValue(v, dotScale.min, dotScale.max, dotReversed),
      // Program lens: binary adoption status (optionally cross-referenced
      // against the program's DER signal), NOT the attention gradient.
      program: programMode ? {
        derComparison,
        enrolledDetected: hexToRgb(PROGRAM_ADOPTION_PALETTE.enrolledDetected),
        detectedOnly: hexToRgb(PROGRAM_ADOPTION_PALETTE.detectedOnly),
        enrolledOnly: hexToRgb(PROGRAM_ADOPTION_PALETTE.enrolledOnly),
        neither: hexToRgb(PROGRAM_ADOPTION_PALETTE.neither),
      } : null,
      // Focus dimming: when an individual is drilled, only that dot stays
      // lit; otherwise a box/lasso selection dims the customers outside it.
      drill: drillSubject && drillReady(ds) ? (k) => isDrillDot(ds, k) : null,
      selection: sel,
      // A live cohort additionally dims everything outside it (`in_focus` per
      // dot), gated on cohortPointsReady (not focusActive) so the round-trip
      // after a cohort change holds the previous paint instead of blanking.
      cohortReady: cohortPointsReady,
      radius: CUSTOMER_DOT_RADIUS_METERS,
    });
    // deck.gl compares the binary data object by reference: one per paint,
    // so a re-built layer (every 0.1 zoom fades the opacity) re-uploads nothing.
    const data = {
      length: ds.n,
      attributes: {
        getPosition: { value: ds.positions, size: 2 },
        getFillColor: { value: colors, size: 4, normalized: true },
        getRadius: { value: radii, size: 1 },
      },
    };
    return { dots: ds, data };
  }, [pointsCache.dots, dotScale, dotField, dotReversed, selectedDots, drillSubject, isDrillDot, drillReady,
      cohortPointsReady, programMode, derComparison]);
  // The drilled dots' positions (the halo), once per bundle and drill.
  const drillRingPoints = useMemo(() => {
    const ds = pointsCache.dots;
    const ring: [number, number][] = [];
    if (!drillSubject) return ring;
    for (let k = 0; k < ds.n; k++) if (isDrillDot(ds, k)) ring.push([ds.positions[2 * k], ds.positions[2 * k + 1]]);
    return ring;
  }, [pointsCache.dots, drillSubject, isDrillDot]);

  const clearSelection = useCallback(() => {
    setSelectionPoly(null);
    setDrawPts([]);
    setSelectTool(null);
    setSelectedCell(null);
  }, []);

  // A click outside the focus group: back to the whole territory in one click
  // (the drawn shape, Genie answer, cohort and any open inspector), with the
  // Undo toast. The top bar's attribute filters are a separate live slice and
  // stay. clearFocus runs even before a pending write lands, so it can't
  // strand a cohort. A Genie answer gets no Undo: it would bring back the
  // cohort without the answer behind it.
  // explicit (the Clear focus button): always clears the server's set, keeps
  // the Undo, and starts a fresh Ask the Map conversation.
  const dismissFocusGroup = useCallback((explicit = false) => {
    const wasGenie = genieCustomers.length > 0;
    clearSelection();
    closeDrill();
    // Only when a Genie answer is the group: resetting drops the conversation.
    if (wasGenie || explicit) resetGenie();
    if (explicit) clearFocus();
    else if (focusActive || focusPending || wasGenie) clearFocus(wasGenie ? { quiet: true } : undefined);
  }, [clearSelection, closeDrill, resetGenie, genieCustomers.length, focusActive, focusPending, clearFocus]);

  // Whether dot k is outside the active focus group: by its in_focus flag
  // once the cohort's dots have landed, else by the drawn shape. null = no
  // group, or not known yet (the click goes through).
  // A live cohort is judged only by its own flags: the drawn shape misses a
  // Customer-grain spread (a boxed customer's other premises).
  const dotOutsideGroup = useCallback((ds: DotSet, k: number): boolean | null => {
    if (focusActive && cohortPointsReady && ds.cohort) return (ds.flags[k] & DOT_FLAG.in_focus) === 0;
    // Before the cohort's dots land, the drawn shape, unless the grain spreads
    // the cohort past it (a boxed customer's or owner's other premises).
    if (!cohortSpreads("rows", grain) && selectionPoly && selectedDots && selectedDots.dots === ds) {
      return selectedDots.mask[k] !== 1;
    }
    return null;
  }, [focusActive, cohortPointsReady, grain, selectionPoly, selectedDots]);

  // A dot click resolves to the selected grain's inspector. Territory dots
  // carry no keys, so their row's keys are looked up first (POST /api/map/rows).
  // With a focus group active, a premise outside it can't be opened: the click
  // dismisses the group first (a second click then opens it).
  const clickDot = useCallback((ds: DotSet, k: number) => {
    if (dotOutsideGroup(ds, k)) { dismissFocusGroup(); return; }
    const open = (premiseNumber: string | null | undefined, accountNumber: string | null | undefined) => {
      if (grain === "premise") { if (premiseNumber) selectPremise(premiseNumber); }
      else if (accountNumber) selectCustomer(accountNumber);
    };
    if (ds.points) { const o = ds.points[k]; open(o.premise_number, o.account_number); return; }
    const c = territoryClientRef.current;
    if (!c || !ds.rows) return;
    c.keys([ds.rows[k]], ds.version ?? undefined)
      .then((keys) => {
        const acct = keys.account_number[0], cid = keys.customer_id[0];
        if (acct && cid) knownCustomerRef.current.set(acct, cid);
        open(keys.premise_number[0], acct);
      })
      .catch((e) => console.error("[territory] dot keys", e));
  }, [grain, selectPremise, selectCustomer, dotOutsideGroup, dismissFocusGroup]);

  // The shape to render: the in-progress drawing, or the committed selection.
  const drawRing = useMemo<[number, number][] | null>(() => {
    if (selectTool === "box" && drawPts.length === 2) {
      const [a, b] = drawPts;
      return [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];
    }
    if (selectTool === "lasso" && drawPts.length >= 2) return drawPts;
    return null;
  }, [selectTool, drawPts]);
  const shapeToRender = selectionPoly || drawRing;

  // deck.gl layers for "points" mode. The zoomed-out view is the MapLibre
  // value choropleth (cells-fill), so deck only carries the interactive
  // customer dots (fading in by zoom) and the selection shape.
  const deckLayers = useMemo(() => buildDeckLayers({
    fadeZoom, dotOpacity, dotAttrs, drillRingPoints, clickDot, selectPremise, selectFromPoint, isDrillMatch, selectTool, shapeToRender, genieActive, genieCustomers, drillSubject, dotField, dotReversed, dotScale, grain, liveMode, activeOutagePointsCache, activeIncidents,
    territoryClientRef,
  }), [fadeZoom, dotOpacity, dotAttrs, drillRingPoints, clickDot, selectPremise, selectFromPoint, isDrillMatch,
      selectTool, shapeToRender, genieActive, genieCustomers,
      drillSubject, dotField, dotReversed, dotScale, grain,
      liveMode, activeOutagePointsCache, activeIncidents]);

  const getDeckTooltip = useCallback(
    (info: any) => deckTooltip(info, pointsCacheRef.current.dots, layer, dotMetric, grain),
    [layer, dotMetric, grain],
  );

  // MapLibre paint expression for the choropleth.
  const fillColor = useMemo(() => {
    if (layer.kind === "categorical") {
      return categoricalColorExpression(layer.property);
    }
    return numericColorExpression(layer.property, minVal, maxVal, layer.kind === "numeric_reversed");
  }, [layer, minVal, maxVal]);

  // Only update zoom + bounds when the gesture FINISHES. During a pan
  // or zoom we keep the previous params (= previous data on screen),
  // so the cells don't disappear mid-gesture.
  // Track zoom continuously (every frame of the gesture) purely to drive the
  // dot cross-fade opacity. Bounds + the settled `zoom` still update only on
  // move-end, so data fetches don't fire mid-gesture.
  const onMove = useCallback((evt: ViewStateChangeEvent) => {
    setLiveZoom(evt.viewState.zoom);
  }, []);

  // Buffered viewport fetch: `bounds` (what we actually query with) is the
  // viewport padded by VIEWPORT_PAD, and we skip updating it entirely — no
  // refetch — while the new viewport is still covered by the last padded
  // bbox we loaded. Small pans reuse data already on hand (no edge blanking,
  // no extra warehouse round trip); a pan/zoom that escapes the padded area
  // still fetches, padded again around the new viewport.
  // Seeded with the same initial estimate as `bounds` so the first onMoveEnd
  // (after the basemap loads) only re-fetches if the real viewport differs.
  const lastFetchedBoundsRef = useRef<Bounds | null>(initialBoundsFromView());

  const onMoveEnd = useCallback((evt: ViewStateChangeEvent) => {
    const map = evt.target;
    const b = map.getBounds();
    const viewport: Bounds = {
      south: b.getSouth(),
      north: b.getNorth(),
      west:  b.getWest(),
      east:  b.getEast(),
    };
    setZoom(evt.viewState.zoom);
    setLiveZoom(evt.viewState.zoom);
    mapPerf()?.causes.push({ t: performance.now(), kind: "camera" });
    if (lastFetchedBoundsRef.current && boundsContain(lastFetchedBoundsRef.current, viewport)) return;
    const padded = padBounds(viewport, VIEWPORT_PAD);
    lastFetchedBoundsRef.current = padded;
    setBounds(padded);
  }, []);

  // Holds the ResizeObserver attached in onLoad below (disconnected on
  // unmount by the effect right after it).
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  // Refine bounds with the exact MapLibre viewport once the basemap has loaded.
  // The initial query was already dispatched from `initialBoundsFromView()`;
  // this update corrects for any difference between the estimate and the real
  // container size, and populates `lastFetchedBoundsRef` with exact values.
  const onLoad = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const b = map.getBounds();
    const padded = padBounds({
      south: b.getSouth(),
      north: b.getNorth(),
      west:  b.getWest(),
      east:  b.getEast(),
    }, VIEWPORT_PAD);
    lastFetchedBoundsRef.current = padded;
    setBounds(padded);
    // Belt-and-braces 2D lock: trackpad pinch can still add bearing even with
    // dragRotate/touchPitch disabled on <Map>, so kill rotation at the gesture
    // handler too.
    const maplibreMap = map.getMap();
    maplibreMap.touchZoomRotate.disableRotation();

    // Submit Feedback reads the map's frame from here.
    unregisterCaptureRef.current?.();
    unregisterCaptureRef.current = registerMapCapture(mapCanvasCapture(maplibreMap));

    // Dev-only escape hatch for inspecting MapLibre's transform/canvas state
    // directly (e.g. after a tab round-trip). Stripped from production bundles.
    if (import.meta.env.DEV) (window as any).__c360map = maplibreMap;
    if (MAP_PERF) {
      (window as any).__c360MapPerf = {
        map: maplibreMap, causes: [], renders: [], dots: () => pointsCacheRef.current.dots, cohort: () => lastCohortRef.current,
        toggleIssueFlag: (flag: string) => setFilters((f) => ({ ...f, issueFlags: toggleSet(f.issueFlags, flag) })),
      } satisfies MapPerfProbe;
    }

    // Guard against MapLibre losing sync with its container — e.g. the
    // drill-rail opening/closing while Explorer is visible, or (belt and
    // braces alongside App.css's .is-hidden, which keeps the container's box
    // non-degenerate while a different nav view is showing) any resize that
    // slips through anyway. Attached here, not in an empty-deps effect: react-
    // map-gl instantiates the MapLibre instance in a microtask after mount, so
    // an effect that reads mapRef.current with `[]` deps runs before it exists
    // and permanently no-ops.
    const el = maplibreMap.getContainer();
    const ro = new ResizeObserver(() => {
      if (el.clientWidth > 0 && el.clientHeight > 0) maplibreMap.resize();
    });
    ro.observe(el);
    resizeObserverRef.current = ro;
  }, []);

  useEffect(() => () => resizeObserverRef.current?.disconnect(), []);

  // Map probe (?map_perf=1): a filter change is a cause; the frame after each
  // layer-data commit is a render.
  useEffect(() => { mapPerf()?.causes.push({ t: performance.now(), kind: "filter" }); }, [debouncedFilters]);
  useEffect(() => {
    const probe = mapPerf();
    const m = mapRef.current?.getMap();
    if (!probe || !m) return;
    const cells = baseCache.rows.length, dots = pointsCache.dots.n;
    m.once("render", () => probe.renders.push({ t: performance.now(), cells, dots }));
    m.triggerRepaint();
  }, [baseCache, pointsCache, programCache, activeCellCache]);

  // Explicit resize on the hidden -> visible edge (tab return). Fix 1
  // (.explorer-root.is-hidden) already keeps the container non-degenerate the
  // whole time, so this is a cheap safety net — harmless when dimensions
  // haven't actually changed — for anything the ResizeObserver above doesn't
  // catch, e.g. the interleaved deck.gl overlay needing its own redraw fired
  // after the transition.
  useEffect(() => {
    if (!visible) return;
    const raf = requestAnimationFrame(() => mapRef.current?.getMap()?.resize());
    return () => cancelAnimationFrame(raf);
  }, [visible]);

  // A populated hex becomes the focus (a click, or the demo tour).
  const commitHex = useCallback((h3: string, cell: CellRow) => {
    // Supersedes any prior box shape WITHOUT dropping the focus (don't call
    // clearSelection, which also nulls selectedCell and would kill the outline
    // for this frame).
    setSelectionPoly(null);
    setDrawPts([]);
    lastFocusPolyRef.current = null;
    if (h3 === selectedCell) return; // already focused — avoid needless round-trip
    setSelectedCell(h3);
    setDrillSubject(null);
    writeFocus(
      { hex: { cellId: h3, resolution: effectiveResolution }, grain },
      "This hex",
      numOrZero(cell.n_customers),
      // focusPlugin's hex rule: only Customer grain spreads.
      { kind: "hexes", resolution: effectiveResolution, cells: [h3], spread: cohortSpreads("hexes", grain) },
    );
  }, [writeFocus, effectiveResolution, selectedCell, grain]);

  const onMapClick = useCallback((e: MapLayerMouseEvent) => {
    // Hex click: in the zoomed-out choropleth (dots not yet showing), clicking a
    // hexagon makes that cell's customers the focus group (like draw / attributes
    // / words — just another way to choose it). Once dots are visible deck owns
    // picking, and during a Genie answer the cells are hidden — so ignore both.
    if (genieActive || dotsVisible) return;
    const features = e.features || [];
    const cellFeature = features.find((f) => f.layer?.id === "cells-fill");
    const h3 = typeof cellFeature?.properties?.h3_index === "string"
      ? (cellFeature.properties.h3_index as string) : null;
    const clickedCell = h3 ? baseCache.rows.find((r) => r.h3_index === h3) : undefined;
    // A cell is "populated" if it exists in the current cell set with at least
    // MIN_CUSTOMERS_FOR_COLOR customers. A cohort-blanked cell (no row in the
    // cohort-scoped geojson), a gray/empty cell, or a click that missed any cell
    // entirely all fall into the empty-click path (→ clear to territory).
    // NOTE: we test here, never by disabling cells-fill interactivity — that
    // would break click-drill through the layer to underlying map features.
    const hitPopulatedHex = !!clickedCell && numOrZero(clickedCell.n_customers) >= MIN_CUSTOMERS_FOR_COLOR;

    if (!hitPopulatedHex) {
      // Empty click (blank space, gray cell, or cohort-blanked cell) → back to
      // the territory, as in the dots tier (dismissFocusGroup: undoable). It
      // drops any box/lasso region too: selectionPoly drives BOTH the blue
      // selection box and the per-hex outlines (selectedHexes).
      dismissFocusGroup();
      return;
    }

    commitHex(h3!, clickedCell!);
  }, [genieActive, dotsVisible, dismissFocusGroup, baseCache.rows, commitHex]);

  const onMapMouseDown = useCallback((e: MapLayerMouseEvent) => {
    if (!selectTool) return;
    drawingRef.current = true;
    setDrawPts([[e.lngLat.lng, e.lngLat.lat]]);
    setSelectionPoly(null);
  }, [selectTool]);

  const onMapMouseMove = useCallback((e: MapLayerMouseEvent) => {
    if (!drawingRef.current || !selectTool) return;
    const pt: [number, number] = [e.lngLat.lng, e.lngLat.lat];
    setDrawPts((prev) => (selectTool === "box" ? [prev[0] || pt, pt] : [...prev, pt]));
  }, [selectTool]);

  const onMapMouseUp = useCallback(() => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    setDrawPts((prev) => {
      let poly: [number, number][] | null = null;
      if (selectTool === "box" && prev.length === 2) {
        const [a, b] = prev;
        poly = [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];
      } else if (selectTool === "lasso" && prev.length >= 3) {
        poly = prev;
      }
      if (poly) {
        setSelectionPoly(poly);
        // A fresh group/region supersedes whatever single customer or hex was
        // last focused — otherwise that panel keeps winning the render
        // precedence and the user never sees what they just drew.
        setDrillSubject(null);
        setSelectedCell(null);
      }
      return [];
    });
    setSelectTool(null); // exit the tool but keep the selection
  }, [selectTool]);

  // Click on empty map (no dot) to dismiss the current focus group, as in the
  // hex view. deck only calls this top-level onClick when no pickable object
  // was hit (the dot layer's onClick returns true and stops here). Clicking
  // INSIDE an active selection shape is left alone — that's interacting with
  // the group; only a click OUTSIDE it clears.
  const onDeckClick = useCallback((info: any) => {
    if (info?.object || selectTool) return; // hit a dot, or mid-draw
    // In the hex tier, MapLibre's cells-fill owns all click handling (onMapClick).
    // deck must not race onMapClick — a simultaneous fire causes non-deterministic
    // focus clears or double-commits. Guard here so deck is fully silent in hex view.
    if (!dotsVisible && !genieActive) return;
    const c = info?.coordinate;
    if (selectionPoly && c && pointInPolygon(c[0], c[1], selectionPoly)) return;
    if (selectionPoly || focusActive || genieCustomers.length > 0) { dismissFocusGroup(); return; }
    if (drillSubject) closeDrill();
  }, [selectTool, dotsVisible, genieActive, selectionPoly, focusActive, genieCustomers.length, drillSubject, dismissFocusGroup, closeDrill]);

  // "Frame territory" — pure navigation: fit the camera to every customer in the
  // dataset. Always available; does NOT touch the focus group (clearing is a
  // separate, explicit action so reframing the map never drops your cohort).
  const frameTerritory = useCallback(() => {
    const m = mapRef.current;
    if (!m) return;
    if (territoryBounds) {
      m.fitBounds(
        [[territoryBounds.west, territoryBounds.south], [territoryBounds.east, territoryBounds.north]],
        { padding: 48, duration: 800 },
      );
    } else {
      m.flyTo({ center: [INITIAL_VIEW.longitude, INITIAL_VIEW.latitude], zoom: INITIAL_VIEW.zoom, duration: 800 });
    }
  }, [territoryBounds]);

  // "Clear focus" — drop the focus group entirely (the drawn shape, any Genie
  // answer, and the cohort), returning metrics to the whole-territory default.
  // Leaves the camera where it is so you keep your place; use Frame territory to
  // reframe the macro view.
  const clearFocusGroup = useCallback(() => {
    dismissFocusGroup(true);
    // Attribute filters are a separate live-slice state (see nActiveFilters /
    // the top-bar filter chip) — clear them too, or "Clear focus" would leave
    // the map silently narrowed even though the tooltip promises a return to
    // the whole territory.
    setFilters(emptyFilterState());
  }, [dismissFocusGroup]);

  // "Frame cohort" — fit the map to the focus set's extent, but keep the zoom in
  // the DOTS range so the focus group stays visible as highlighted dots. Without
  // a zoom floor, framing a spread cohort drops below DOTS_FADE_START and the map
  // swaps to the full-color hex choropleth — which hides what's actually selected.
  const frameCohort = useCallback(() => {
    const ext = focusSummary?.extent;
    const m = mapRef.current;
    if (!m || !ext) return;
    // Zoom in [DOTS_FADE_END, 13]: never out into the hex view, never
    // over-zoomed on a tiny cohort. A cohort wider than the dots view shows its
    // dense centre as dots; the user can pan to see the rest.
    flyToBounds(m, [[ext.west, ext.south], [ext.east, ext.north]], { padding: 64, duration: 800, minZoom: DOTS_FADE_END, maxZoom: 13 });
  }, [focusSummary]);

  // Top-bar search picked a customer, or the profile drawer asked to show all
  // locations for a multi-site customer: drop any group/genie context, fly/fit
  // the map to them, and open their individual drill. Keyed on the request
  // timestamp so re-picking the same customer still re-focuses.
  useEffect(() => {
    if (!focus) return;
    // Drawer location-switch: sync to one premise without tearing down the
    // active cohort/genie context. pivotSubject flies the camera and sets the
    // drill (blue halo), reusing the same path as the in-map rail pivot.
    if (focus.premiseNumber && !focus.account) {
      pivotSubject({ kind: "premise", premiseNumber: focus.premiseNumber, lat: focus.lat, lon: focus.lon });
      return;
    }
    clearSelection();
    resetGenie();
    if (focus.account) setDrillSubject({ kind: "customer", accountNumber: focus.account });
    const m = mapRef.current;
    if (!m) return;
    // Multiple premises (e.g. a chain customer's sites): fit the camera to
    // their extent instead of flying to one point. Unlike frameCohort, no
    // zoom FLOOR here — sites can be spread across counties, and forcing a
    // minimum zoom would crop some out of view. Only cap the max zoom so a
    // tightly-clustered set doesn't over-zoom.
    const pts = focus.points && focus.points.length > 1 ? focus.points : null;
    if (pts) {
      const lons = pts.map((p) => p.lon);
      const lats = pts.map((p) => p.lat);
      flyToBounds(m, [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        { padding: 80, duration: 900, maxZoom: 13 });
    } else if (Number.isFinite(focus.lat) && Number.isFinite(focus.lon)) {
      m.flyTo({ center: [focus.lon, focus.lat], zoom: Math.max(zoom, 13.5), duration: 900 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.ts]);

  // ── The demo tour's handle (demo/registry.ts): the same state changes the
  // controls make. Reassigned every render, so the tour reads current values.
  const lastAnswer = genieTurns.length === 0 ? "none" : genieTurns[genieTurns.length - 1].status;
  const demoRef = useRef<MapDemoHandle | null>(null);
  demoRef.current = {
    reset: () => {
      clearSelection();
      resetGenie();
      if (focusActive) void clearFocus({ quiet: true });
      setFilters(emptyFilterState());
      closeDrill();
      setLayerId("complaints_per_1k");
      setComplaintTheme("");
      setRenderMode("auto");
      setHexResOverride(null);
      preSnapGrainRef.current = null;
      setGrain("premise");
      setFocusPanelOpen(false);
      setSavingGroupAt(false);
    },
    frameTerritory: (durationMs) => {
      const m = mapRef.current;
      if (!m) return;
      if (territoryBounds) {
        m.fitBounds([[territoryBounds.west, territoryBounds.south], [territoryBounds.east, territoryBounds.north]], { padding: 48, duration: durationMs });
      } else {
        m.flyTo({ center: [INITIAL_VIEW.longitude, INITIAL_VIEW.latitude], zoom: INITIAL_VIEW.zoom, duration: durationMs });
      }
    },
    flyTo: (at, z, durationMs) => { mapRef.current?.flyTo({ center: [at.lon, at.lat], zoom: z, duration: durationMs }); },
    setGrain: (g) => { preSnapGrainRef.current = null; setGrain(g); },
    // The reddest well-populated hex on screen: the layer's own coloured
    // value, so the pick is visibly the hot one. The tour then centres it.
    hottestCell: () => {
      const m = mapRef.current;
      if (!m || dotsVisible) return null;
      const b = m.getBounds();
      let best: { h3: string; at: { lat: number; lon: number }; v: number } | null = null;
      for (const r of baseCache.rows) {
        if (numOrZero(r.n_customers) < HOT_CELL_MIN_CUSTOMERS) continue;
        const [lat, lon] = cellToLatLng(r.h3_index);
        if (!b.contains([lon, lat])) continue;
        const v = numOrZero(r[layer.property as keyof CellRow] as number);
        if (!best || v > best.v) best = { h3: r.h3_index, at: { lat, lon }, v };
      }
      return best && { h3: best.h3, at: best.at };
    },
    selectCell: (h3) => {
      // A hex picked at another zoom: the one at this zoom's resolution under
      // its centre.
      const id = getResolution(h3) === effectiveResolution ? h3 : latLngToCell(...cellToLatLng(h3), effectiveResolution);
      const cell = baseCache.rows.find((r) => r.h3_index === id);
      if (!cell || dotsVisible || genieActive) return false;
      commitHex(id, cell);
      return true;
    },
    selectShape: (ring) => {
      // As finishing a box drag (onMapMouseUp).
      setSelectTool(null);
      setDrawPts([]);
      setDrillSubject(null);
      setSelectedCell(null);
      setSelectionPoly(ring);
    },
    saveGroup: async (name) => {
      const out = await saveCurrentGroupAs(unusedGroupName(name, focusGroups));
      return "groupId" in out ? out.groupId : null;
    },
    ask: (q) => { void submitAsk(q); },
    setAskText: (t) => { setChatOpen(true); setAskInput(t); },
    project: (at) => {
      const m = mapRef.current;
      if (!m) return null;
      const p = m.project([at.lon, at.lat]);
      const r = m.getContainer().getBoundingClientRect();
      if (p.x < 0 || p.y < 0 || p.x > r.width || p.y > r.height) return null;
      return { x: r.left + p.x, y: r.top + p.y };
    },
    status: () => ({
      moving: mapRef.current?.isMoving() ?? false,
      zoom,
      cellsLoading: baseCellsLoading || effectiveResolution !== resolution,
      cellCount: layerData.rows.length,
      focusActive,
      focusReady: focusActive && !focusPending && summaryVersion === focusVersion && groupDataCurrent && !groupLoading
        && (dotsVisible ? cohortReady : cohortRevealReady || genieActive),
      canSave: canSaveGroup,
      drillOpen: drillSubject !== null,
      asking,
      lastAnswer,
    }),
  };
  useEffect(() => registerMapDemo(() => demoRef.current!), []);

  return (
    <div className="explorer-shell">
      <ExplorerContextBar
        scope={scope}
        focusActive={focusActive}
        focusSummary={focusSummary}
        focusLabel={focusLabel}
        groupData={groupData}
        groupLoading={groupLoading}
        grain={grain}
        setGrain={setGrain}
        layer={layer}
        preSnapGrainRef={preSnapGrainRef}
        nActiveFilters={nActiveFilters}
        filterSummary={filterSummary}
        setFilters={setFilters}
        frameTerritory={frameTerritory}
        frameCohort={frameCohort}
        clearFocusGroup={clearFocusGroup}
        savedStateAvailable={savedStateAvailable}
        savingGroup={savingGroup}
        setSavingGroupAt={setSavingGroupAt}
        canSaveGroup={canSaveGroup}
        currentSaveable={currentSaveable}
        activeLoadedGroup={activeLoadedGroup}
        focusGroups={focusGroups}
        saveCurrentGroup={saveCurrentGroup}
        focusPanelOpen={focusPanelOpen}
        setFocusPanelOpen={setFocusPanelOpen}
      />
    <div className="explorer-map-wrap">
      <div className="explorer-map-container">
        <MapToolbar
          layerId={layerId}
          setLayerId={setLayerId}
          layer={layer}
          grain={grain}
          setGrain={setGrain}
          preSnapGrainRef={preSnapGrainRef}
          complaintTheme={complaintTheme}
          setComplaintTheme={setComplaintTheme}
          programId={programId}
          setProgramId={setProgramId}
          programs={programs}
          baseCellsLoading={baseCellsLoading}
          pointsLoading={pointsLoading}
          programCellsLoading={programCellsLoading}
          activeCellsLoading={activeCellsLoading}
          pointsError={pointsError}
          renderModeLocked={renderModeLocked}
          effectiveRenderMode={effectiveRenderMode}
          setRenderMode={setRenderMode}
          genieActive={genieActive}
          dotsVisible={dotsVisible}
          resolution={resolution}
          hexResOverride={hexResOverride}
          setHexResOverride={setHexResOverride}
          pointsSampled={pointsSampled}
          pointsShown={pointsCache.dots.n}
          pointsTotal={pointsTotal}
          territoryStatus={territoryStatus}
          selectTool={selectTool}
          clearSelection={clearSelection}
        />

        {/* Grain-spread note: transient, dismissible. Shown only in the
            hex tier when a Customer-grain selection lit hexes beyond the drawn
            area (because premise_id is NULL → every hex holding any premise of
            the cohort's customers lights up). */}
        {!dotsVisible && selectionSpreadAcrossHexes && !spreadNoteDismissed && (
          <div className="map-spread-note" role="status">
            <span>Customer grain — these customers' premises in other areas are highlighted too.</span>
            <button
              type="button"
              className="map-spread-note-dismiss"
              onClick={() => setSpreadNoteDismissed(true)}
              aria-label="Dismiss"
            >×</button>
          </div>
        )}

        {focusNote !== null && (
          <div className="map-spread-note" role="status">
            <span>{focusNote}</span>
            <button type="button" className="map-spread-note-dismiss" onClick={() => setFocusNote(null)} aria-label="Dismiss">×</button>
          </div>
        )}

        {/* Undo toast: shown after an accidental empty-click clear.
            Auto-dismisses after 7 s; clicking Undo replays the last cohort. */}
        {undoSnapshot && (
          <div className="map-undo-toast" role="status">
            <span>Focus cleared</span>
            <button type="button" className="map-undo-btn" onClick={restoreFocus}>Undo</button>
          </div>
        )}

        {/* Center-screen cue while the H3 grid is re-resolving on zoom, or
            while a hex cohort commit is in the blank-then-reveal gap.
            Purely additive (pointer-events: none). */}
        {(gridResChanging || cellsRevealPending) && (
          <div className="map-center-loading" role="status" aria-live="polite">
            <span className="map-center-spinner" />
            <span>Updating…</span>
          </div>
        )}

        {/* First-load spinner: no prior data, warehouse request in flight.
            Pointer-events: none so it doesn't block map interaction. */}
        {baseCellsLoading && baseCache.rows.length === 0 && !baseCellsError && (
          <div className="map-center-loading" role="status" aria-live="polite" style={{ pointerEvents: "none" }}>
            <span className="map-center-spinner" />
            <span>Loading map…</span>
          </div>
        )}

        {/* Terminal error — prior data (if any) still shown; Retry available. */}
        {baseCellsError && !baseCellsLoading && (
          <div
            className="map-center-loading"
            role="alert"
            style={{ pointerEvents: "auto", cursor: "default", flexDirection: "column", gap: 8, borderRadius: 12, padding: "14px 20px" }}
          >
            <span style={{ fontSize: 12, opacity: 0.8 }}>Map data unavailable</span>
            <button
              type="button"
              className="theme-toggle"
              onClick={() => { setBaseCellsError(null); setCellsRetrySeq((n) => n + 1); }}
            >
              Retry
            </button>
          </div>
        )}

        <BasemapControls avail={basemap} layer={shownLayer} onLayer={setMapLayer} />

        <Map
          ref={mapRef}
          initialViewState={INITIAL_VIEW}
          mapStyle={mapStyle}
          attributionControl={false}
          onMove={onMove}
          onMoveEnd={onMoveEnd}
          onLoad={onLoad}
          onClick={onMapClick}
          onMouseDown={onMapMouseDown}
          onMouseMove={onMapMouseMove}
          onMouseUp={onMapMouseUp}
          dragPan={selectTool === null}
          cursor={selectTool ? "crosshair" : undefined}
          interactiveLayerIds={!genieActive && !dotsVisible ? ["cells-fill"] : []}
          dragRotate={false}
          touchPitch={false}
          pitchWithRotate={false}
          maxPitch={0}
          minZoom={6}
          maxZoom={16}
          style={{ width: "100%", height: "100%" }}
        >
          <NavigationControl position="top-right" showCompass={false} />
          {/* Credits and scale along the bottom-left, under the legend: the
              bottom-right is the Ask the Map panel's. The credits must stay
              visible (OpenStreetMap's license). */}
          <AttributionControl position="bottom-left" compact={false} />
          <ScaleControl position="bottom-left" unit="imperial" />
          {/* Value choropleth — each H3 hexagon shaded by the active lens's
              real metric value on the fixed legend scale. This is the
              zoomed-out view; it sits under the deck.gl dots (interleaved
              deck layers render above style layers) and fades out as the
              dots fade in. Hidden during a Genie answer, where the matched
              dots are the whole story. */}
          {!genieActive && (
            <Source id="cells" type="geojson" data={geojson as any}>
              <Layer
                id="cells-fill"
                type="fill"
                paint={{
                  // No dimming: when a focus group is active the /cells query
                  // itself is scoped to the cohort (see the cells fetch above),
                  // so this fill IS the cohort view already — "where" and "how
                  // much" in one layer, on the same legend scale.
                  // cellsRevealPending: zero opacity hides stale territory fills
                  // immediately on commit while cells-selected (same source) keeps
                  // rendering the clicked-hex outline from the old geojson.
                  "fill-color": fillColor as any,
                  "fill-opacity": cellsRevealPending ? 0 : hexFillOpacity,
                  "fill-opacity-transition": { duration: 160, delay: 0 },
                }}
              />
              <Layer
                id="cells-line"
                type="line"
                paint={{
                  "line-color": "rgba(255,255,255,0.22)",
                  "line-width": 0.5,
                  "line-opacity": cellsRevealPending ? 0 : hexLineOpacity,
                }}
              />
              {/* Outline the drilled hex so the focus reads on the map. */}
              <Layer
                id="cells-selected"
                type="line"
                filter={selectedCell && !dotsVisible ? ["==", ["get", "h3_index"], selectedCell] : ["==", ["get", "h3_index"], "__none__"]}
                paint={{ "line-color": "#4f8ff7", "line-width": 2.5,
                  "line-opacity": effectiveRenderMode === "hex" ? 1 : ["step", ["zoom"], 1, DOTS_FADE_START, 0] }}
              />
              {/* Outline every hex inside a box/lasso region selection. */}
              <Layer
                id="cells-selected-multi"
                type="line"
                filter={selectedHexIds.length > 0
                  ? ["in", ["get", "h3_index"], ["literal", selectedHexIds]]
                  : ["==", ["get", "h3_index"], "__none__"]}
                paint={{ "line-color": "#4f8ff7", "line-width": 1.5, "line-opacity": 0.9 }}
              />
              {/* Cohort accent outline — when a focus group is active every
                  returned (non-gray) cell IS a cohort cell (the query is
                  already scoped), so this traces the cohort's edge straight
                  from the same source, no extra round-trip. Tracing the edge
                  (not filling) avoids blanketing the whole territory for a
                  spread-out cohort and hiding the real metric colors. */}
              <Layer
                id="cells-cohort-outline"
                type="line"
                filter={cohortCellsReady && !dotsVisible
                  ? [">=", ["to-number", ["coalesce", ["get", "n_customers"], 0]], MIN_CUSTOMERS_FOR_COLOR]
                  : ["==", ["get", "h3_index"], "__none__"]}
                // Off from the dots' zoom on the live (GPU) zoom, so it never
                // lingers over dots mid-gesture; pinned to Hexes it stays.
                paint={{ "line-color": "#4f8ff7", "line-width": 1.2,
                  "line-opacity": effectiveRenderMode === "hex"
                    ? COHORT_OUTLINE_OPACITY
                    : ["step", ["zoom"], COHORT_OUTLINE_OPACITY, DOTS_FADE_START, 0] }}
              />
            </Source>
          )}
          {/* pickingRadius: the meters-based dot radius (see CUSTOMER_DOT_RADIUS_METERS)
              clamps to its 1.5px min at zoom ~12-13, so a few pixels of picking slack
              keeps dot clicks reliable at that zoom without changing the
              rendered (visual) size. */}
          {/* getCursor: deck.gl overwrites the canvas cursor on every pointermove,
              so <Map cursor="crosshair"> is ineffective while deck is mounted.
              Drive it from deck instead so the crosshair holds while a draw tool
              is armed. getDragging/isHovering are the standard deck cursor args. */}
          <DeckOverlay
            interleaved
            layers={deckLayers}
            getTooltip={getDeckTooltip}
            onClick={onDeckClick}
            pickingRadius={4}
            getCursor={({ isDragging }: { isDragging: boolean }) =>
              selectTool ? "crosshair" : isDragging ? "grabbing" : "grab"}
          />
        </Map>

        <MapLegend
          layer={layer}
          grain={grain}
          minVal={minVal}
          maxVal={maxVal}
          maxClamped={maxClamped}
          unmappedPct={unmappedPct}
          program={programMode && dotsVisible ? {
            derComparison, derLabel, counts: programCounts,
          } : null}
          dots={(dotsVisible || genieActive) && !programMode && !liveMode ? {
            label: dotMetric?.label ?? "Customer attention",
            unit: dotMetric?.unit ?? "",
            min: dotScale.min, max: dotScale.max,
            reversed: dotReversed, attention: !dotMetric,
          } : null}
          live={liveMode ? {
            dotsVisible,
            outInView: activeOutagePointsCache.length,
            incidents: activeIncidents.length,
          } : null}
        />

        <MapChat
          chatOpen={chatOpen}
          setChatOpen={setChatOpen}
          chatBodyRef={chatBodyRef}
          genieTurns={genieTurns}
          resetGenie={resetGenie}
          focusActive={focusActive}
          askInput={askInput}
          setAskInput={setAskInput}
          asking={asking}
          askElapsed={askElapsed}
          submitAsk={submitAsk}
        />
      </div>

      {drillSubject?.kind === "premise" ? (
        // Drilling INTO one subject is the only thing that overrides the
        // focus group in the rail (it's a detail view, not a scope). A dot
        // click resolves here by default — the pivot
        // chip switches to the Customer card below without leaving the rail.
        <PremiseDrillCard
          premiseNumber={drillSubject.premiseNumber}
          onClose={closeDrill}
          onOpenFull={onJumpToSubject}
          onPivot={pivotSubject}
          backToGroup={focusActive}
        />
      ) : drillSubject?.kind === "customer" ? (
        <CustomerDrillPanel
          accountNumber={drillSubject.accountNumber}
          // The premise this customer was drilled INTO from (if any) — the
          // anchor still holds it after the pivot, so the customer card can
          // offer a one-click return to exactly where the user started.
          originPremiseNumber={drillAnchor?.premiseNumber ?? null}
          onClose={closeDrill}
          onOpenFull={onJumpToSubject}
          onPivot={pivotSubject}
          backToGroup={focusActive}
        />
      ) : (
        // The rail ALWAYS reflects the focus group — the chosen cohort (hex /
        // draw / attributes / words) or, by default, the whole service territory.
        <FocusPanel
          data={groupData}
          loading={groupLoading}
          focusActive={focusActive}
          label={focusLabel}
          grain={grain}
          onSelectCustomer={selectCustomer}
          onSelectPremise={selectPremise}
          program={programLens}
        />
      )}

      {/* The "Build focus group" builder opens as an overlay pinned to the
          right rail's footprint (same width, same column) — it's the panel that
          the rail's metrics answer to, so it takes over that space while open. */}
      {focusPanelOpen && (
        <FocusGroupBuilder
          setFocusPanelOpen={setFocusPanelOpen}
          focusActive={focusActive}
          focusSummary={focusSummary}
          cohortReady={cohortReady}
          focusLabel={focusLabel}
          clearFocus={clearFocusGroup}
          savedStateAvailable={savedStateAvailable}
          canSaveGroup={canSaveGroup}
          currentSaveable={currentSaveable}
          savingGroup={savingGroup}
          setSavingGroup={setSavingGroup}
          saveCurrentGroup={saveCurrentGroup}
          activeLoadedGroup={activeLoadedGroup}
          focusGroups={focusGroups}
          groupNote={groupNote}
          loadFocusGroup={loadFocusGroup}
          filters={filters}
          setFilters={setFilters}
          nActiveFilters={nActiveFilters}
          applyFiltersAsFocus={applyFiltersAsFocus}
          genieTurns={genieTurns}
          askInput={askInput}
          setAskInput={setAskInput}
          asking={asking}
          askElapsed={askElapsed}
          submitAsk={submitAsk}
          selectTool={selectTool}
          setSelectTool={setSelectTool}
          selectionPoly={selectionPoly}
          clearSelection={clearSelection}
          dotsVisible={dotsVisible}
        />
      )}
    </div>
    </div>
  );
}
