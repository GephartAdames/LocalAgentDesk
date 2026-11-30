export function provinceRanking(rows, province) {
  return rows
    .filter((row) => row.province === province)
    .sort((left, right) => left.count - right.count)
    .slice(0, 10);
}
