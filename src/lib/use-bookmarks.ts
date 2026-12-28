"use client";

import { useSyncExternalStore, useCallback, useMemo } from "react";
import {
  subscribe,
  getBookmarks,
  isBookmarked,
  toggleBookmark,
  type Bookmark,
  type BookmarkType,
} from "@/lib/bookmarks";

export type { BookmarkType };

// A snapshot must be the same object until something changes, or React loops
const NONE: Bookmark[] = [];

/**
 * React hook for bookmarks. Uses useSyncExternalStore for tear-free reads.
 */
export function useBookmarks() {
  const bookmarks = useSyncExternalStore(
    subscribe,
    getBookmarks,
    () => NONE // SSR snapshot
  );

  return { bookmarks };
}

export function useBookmarksByType(type: BookmarkType) {
  const { bookmarks } = useBookmarks();
  return useMemo(() => bookmarks.filter((b) => b.type === type), [bookmarks, type]);
}

export function useIsBookmarked(type: BookmarkType, name: string) {
  const subscribeFn = useCallback((cb: () => void) => subscribe(cb), []);
  const getSnapshot = useCallback(() => isBookmarked(type, name), [type, name]);
  return useSyncExternalStore(subscribeFn, getSnapshot, () => false);
}

export function useToggleBookmark() {
  return useCallback(
    (type: BookmarkType, name: string, label?: string) => toggleBookmark(type, name, label),
    []
  );
}
