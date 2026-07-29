/**
 * A fixed product catalog. In a real server this is a database read; here it is
 * a constant so the example has no infrastructure of its own and the interesting
 * part — the state handle pattern — stays in view.
 */

export interface Product {
    sku: string;
    name: string;
    /** Minor units (cents). Never store money as a float. */
    priceCents: number;
    stock: number;
}

export const CATALOG: readonly Product[] = [
    { sku: 'ESP-CUP-01', name: 'Espresso cup, 80ml', priceCents: 1200, stock: 40 },
    { sku: 'TRV-MUG-01', name: 'Travel mug, 350ml', priceCents: 2400, stock: 25 },
    { sku: 'MUG-RACK-01', name: 'Wall mug rack, 6 hooks', priceCents: 3600, stock: 8 },
    { sku: 'BEAN-ETH-1K', name: 'Ethiopia Yirgacheffe, 1kg', priceCents: 4200, stock: 12 },
    { sku: 'GRIND-HND-01', name: 'Hand grinder, conical burr', priceCents: 8900, stock: 3 }
];

export function findProduct(sku: string): Product | undefined {
    return CATALOG.find(product => product.sku === sku.trim().toUpperCase());
}

export function formatMoney(cents: number): string {
    return `$${(cents / 100).toFixed(2)}`;
}
