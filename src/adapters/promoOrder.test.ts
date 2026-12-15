import { describe, expect, it } from 'vitest';
import {
  clientPromoSlots,
  isLoyaltyPromo,
  isPaymentPromo,
  isSecondaryPromo,
  vtexTeaserPromotion,
} from './promoOrder.js';
import type { Promotion } from './types.js';

const text = (description: string): Pick<Promotion, 'type' | 'description'> => ({ type: 'unknown', description });

describe('secondary promotions: card, payment method and loyalty', () => {
  it.each([
    'Tarjeta Carrefour 15%',
    'Tarjeta Carrefour 20% Off Martes',
    'Cuenta Digital Carrefour 15% Off Viernes',
    '40% Off Tarjeta Carrefour o Cuenta digital Max 8 23 A 2906',
    'Tarjeta Comunidad Coto 10%',
    '3 cuotas de $1476.33',
  ])('reads %s as a card or payment method', (description) => {
    expect(isPaymentPromo(text(description))).toBe(true);
    expect(isSecondaryPromo(text(description))).toBe(true);
  });

  it.each([
    // Carrefour's loyalty program, as its VTEX teasers write it.
    'PROMO-2do al 50% Mi Crf Max 8 unidades Combinable CIF-Reg-2-50-Gigante10 al 17.12',
    'PROMO-2do al 80% Mi Crf Max 8 unidades Combinable AYUDIN-Reg-2-80-Black30 al 11/11',
    'PROMO-2do al 70% Mi Crf Max 8 unidades Combinable VIM-Reg-2-70-As12 al 17.11',
    '2do al 50% MiCrf',
    'Precio exclusivo Mi Carrefour',
    '20% Más Club',
    'Club Día 2x1',
    'Club La Anónima 15%',
    'Comunidad Coto 2do al 50%',
    'Jumbo Prime 2do al 80%',
    'Precio socios',
    'Exclusivo asociados 10%',
  ])('reads %s as a loyalty deal', (description) => {
    expect(isLoyaltyPromo(text(description))).toBe(true);
    expect(isSecondaryPromo(text(description))).toBe(true);
  });

  it.each([
    'PROMO-2do al 70% Max 8 unidades Combinable AYUDIN-Reg-2-70-Black2 al 9.12',
    // A sales channel, not a membership.
    'PROMO-Exclusivo online 2do al 50% Iguales-Reg-2-50-J&J1/9 al 7/9',
    // Brands inside a teaser are not program names.
    'PROMO-2do al 50% Max 8 unidades Combinable CLUB SOCIAL-Reg-2-50-As12 al 17.11',
    'PROMO-2do al 70% Max 8 unidades Combinable PRIME-Reg-2-70-Black2 al 9.12',
    // Cencosud's loyalty deals only say so in their type, not in the text.
    '2do al 80% — vigente 18/11 al 24/11',
    '25%Dto — No acumulable con otras promos',
    'Precio mayorista desde 3 u.',
    'Folleto Maxi',
    'Oferta MercadoLibre',
    'Lleva 3 Pagá 2',
    'Promoción',
    '- 30%',
  ])('keeps %s as a product deal', (description) => {
    expect(isSecondaryPromo(text(description))).toBe(false);
  });

  it('trusts the stored type when the text says nothing', () => {
    expect(isSecondaryPromo({ type: 'loyalty', description: '2do al 80% — vigente 18/11 al 24/11' })).toBe(true);
    expect(isSecondaryPromo({ type: 'payment_method', description: 'Descuento con medio de pago' })).toBe(true);
  });

  it('types a VTEX teaser by its name', () => {
    expect(vtexTeaserPromotion('Tarjeta Carrefour 15%').type).toBe('payment_method');
    expect(vtexTeaserPromotion('PROMO-2do al 50% Mi Crf Max 8 unidades Combinable CIF-Reg-2-50-Giga', 2).type).toBe(
      'loyalty',
    );
    expect(vtexTeaserPromotion('PROMO-2do al 70% Max 8 unidades Combinable AYUDIN-Reg-2-70-Black', 2).type).toBe('bundle');
    expect(vtexTeaserPromotion('Exclusivo online 15%').type).toBe('discount');
  });
});

describe('clientPromoSlots', () => {
  const card: Promotion = { type: 'payment_method', description: 'Tarjeta Carrefour 15%', discountPct: 15 };
  const account: Promotion = { type: 'payment_method', description: 'Cuenta Digital Carrefour 15% Off Viernes' };
  const miCrf: Promotion = { type: 'bundle', description: 'PROMO-2do al 50% Mi Crf Max 8 unidades' };
  const deal: Promotion = { type: 'bundle', description: 'PROMO-2do al 70% Max 8 unidades' };
  const markdown: Promotion = { type: 'discount', description: '25%', discountPct: 25 };
  const slots = (promos: Promotion[]) => {
    const s = clientPromoSlots(promos);
    return [s.promo1?.description ?? null, s.promo2?.description ?? null];
  };

  it('one primary and secondaries: the primary, then the first secondary', () => {
    expect(slots([deal, card, account])).toEqual([deal.description, card.description]);
  });

  it('a card listed first by the site goes after the product deal', () => {
    expect(slots([card, account, deal])).toEqual([deal.description, card.description]);
  });

  it('two primaries take both slots and leave the card out', () => {
    expect(slots([card, markdown, deal])).toEqual([markdown.description, deal.description]);
  });

  it('only secondaries: Promoción_1 empty, the first secondary in Promoción_2', () => {
    expect(slots([card])).toEqual([null, card.description]);
    expect(slots([account, card])).toEqual([null, account.description]);
    expect(slots([miCrf, card])).toEqual([null, miCrf.description]);
  });

  it('a Mi Crf deal is a secondary, after the product deal', () => {
    expect(slots([miCrf, deal])).toEqual([deal.description, miCrf.description]);
  });

  it('only one primary: Promoción_2 empty', () => {
    expect(slots([deal])).toEqual([deal.description, null]);
  });

  it('no promotions: both empty', () => {
    expect(slots([])).toEqual([null, null]);
  });

  it('counts a repeated text once', () => {
    expect(slots([deal, { ...deal }, card])).toEqual([deal.description, card.description]);
  });
});
