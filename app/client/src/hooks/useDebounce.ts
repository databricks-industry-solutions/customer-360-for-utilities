import { useEffect, useState } from "react";

// Generic debounce hook. Returns a value that only updates after `delay` ms of
// stability. Used to batch rapid filter-chip toggles into a single warehouse
// request while keeping map navigation (bounds/zoom) changes immediate.
export function useDebounce<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState<T>(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return debounced;
}
