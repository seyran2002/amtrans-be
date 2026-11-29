import { roundCurrencyAmount, formatCurrencyAmount } from './currency.utils';

describe('currency.utils', () => {
  describe('AMD rounding policy', () => {
    it('rounds to nearest 10 using standard half-up rounding', () => {
      expect(roundCurrencyAmount(65505, 'AMD')).toBe(65510);
      expect(roundCurrencyAmount(65504, 'AMD')).toBe(65500);
      expect(roundCurrencyAmount(65500, 'AMD')).toBe(65500);
      expect(roundCurrencyAmount(5, 'AMD')).toBe(10);
      expect(roundCurrencyAmount(4, 'AMD')).toBe(0);
      expect(roundCurrencyAmount(0, 'AMD')).toBe(0);
    });

    it('handles floating point precision artifacts', () => {
      expect(roundCurrencyAmount(65504.99999999999, 'AMD')).toBe(65500);
      expect(roundCurrencyAmount(65505.00000000001, 'AMD')).toBe(65510);
      expect(roundCurrencyAmount('65505', 'AMD')).toBe(65510);
    });
  });

  describe('RUB rounding policy', () => {
    it('rounds to nearest whole ruble', () => {
      expect(roundCurrencyAmount(10909.09, 'RUB')).toBe(10909);
      expect(roundCurrencyAmount(10909.5, 'RUB')).toBe(10910);
      expect(roundCurrencyAmount(10909.4, 'RUB')).toBe(10909);
      expect(roundCurrencyAmount(0, 'RUB')).toBe(0);
    });
  });

  describe('Edge cases and formatting', () => {
    it('handles null, undefined, empty string and negative values', () => {
      expect(roundCurrencyAmount(null, 'AMD')).toBe(0);
      expect(roundCurrencyAmount(undefined, 'AMD')).toBe(0);
      expect(roundCurrencyAmount('', 'AMD')).toBe(0);
      expect(roundCurrencyAmount(-65505, 'AMD')).toBe(-65510);
      expect(roundCurrencyAmount(-65504, 'AMD')).toBe(-65500);
    });

    it('formats currency correctly', () => {
      expect(formatCurrencyAmount(65505, 'AMD', true)).toBe('65,510 AMD');
      expect(formatCurrencyAmount(65505, 'AMD', false)).toBe('65,510');
      expect(formatCurrencyAmount(10909.09, 'RUB', true)).toBe('10,909 RUB');
    });
  });
});
