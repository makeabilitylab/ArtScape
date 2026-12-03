"""
Disjoint Set Union (Union-Find) with path compression and union by rank.
"""


class DSU:
    """Disjoint Set Union for efficient cluster management."""

    def __init__(self, n: int):
        self.parent = list(range(n))
        self.rank = [0] * n
        self.n = n

    def find(self, x: int) -> int:
        """Find root with path compression."""
        if self.parent[x] != x:
            self.parent[x] = self.find(self.parent[x])
        return self.parent[x]

    def union(self, x: int, y: int) -> bool:
        """
        Union by rank. Returns True if x and y were in different sets.
        """
        rx, ry = self.find(x), self.find(y)
        if rx == ry:
            return False
        if self.rank[rx] < self.rank[ry]:
            rx, ry = ry, rx
        self.parent[ry] = rx
        if self.rank[rx] == self.rank[ry]:
            self.rank[rx] += 1
        return True

    def connected(self, x: int, y: int) -> bool:
        return self.find(x) == self.find(y)

    def groups(self) -> dict[int, list[int]]:
        """Return mapping from root -> list of member indices."""
        result: dict[int, list[int]] = {}
        for i in range(self.n):
            root = self.find(i)
            if root not in result:
                result[root] = []
            result[root].append(i)
        return result
