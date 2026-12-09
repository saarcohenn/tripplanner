// The map colours live in their own file, not in TripMap.tsx, so the Plan page can colour its
// rows without pulling in the map libraries (Google Maps came along with any import from there).

/**
 * Pin colours: the chart hues from styles.css (--series-*), minus yellow and red — in this app
 * those mean "now" and "warning", and a map pin mustn't borrow them. Food keeps the orange it
 * wears on the Expenses chart. Eight categories is more than any palette keeps apart for every
 * colourblind reader, so the legend and each pin's label carry the name; colour only helps.
 * (Map libraries take literal colours, not CSS variables, hence the copies.)
 */
export const CATEGORY_COLORS: Record<string, string> = {
  sight: "#2a78d6", attractions: "#4a3aa7", landmarks: "#4a5468", food: "#eb6834",
  nature: "#008300", shopping: "#1baf7a", nightlife: "#e87ba4", other: "#a0a5b0",
};

/** The day's route in ink (--route), light on the dark map. Stop pins stay ink in both themes:
 *  their white ring and number read on either map. */
export const ROUTE_COLOR = { light: "#172033", dark: "#e8ecf5" } as const;
export const STOP_COLOR = "#172033";
