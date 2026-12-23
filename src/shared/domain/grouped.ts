/** The items by key, each list in the items' order (`Map.groupBy` is outside the TypeScript lib the repo targets). */
export function grouped<Item, Key>(
  items: Iterable<Item>,
  key: (item: Item) => Key
): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();
  for (const item of items) {
    const at = key(item);
    const group = groups.get(at);
    if (group) {
      group.push(item);
    } else {
      groups.set(at, [item]);
    }
  }
  return groups;
}
