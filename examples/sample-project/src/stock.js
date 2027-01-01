export class Stock {
  constructor(units = 0) {
    if (!Number.isSafeInteger(units) || units < 0) {
      throw new RangeError("Expected a non-negative stock count");
    }
    this.units = units;
  }

  reserve(quantity) {
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new RangeError("Expected a positive quantity");
    }
    if (quantity > this.units) return false;
    this.units -= quantity;
    return true;
  }
}
