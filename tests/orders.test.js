import { describe, expect, it } from 'vitest';
import { createOrderService } from '../src/application/orders.js';
import { buildQuote, customerStatus, isExplicitConfirmation, orderInputs, sameQuote, summaryText } from '../src/domain/orders.js';

describe('reglas de pedidos', () => {
  it('calcula subtotales y total decimal exactos, sin cargos adicionales', () => {
    const products = new Map([
      [1, { name: 'Cemento', unit: 'bolsa', price: '28.50', stock: 10 }],
      [2, { name: 'Brocha', unit: 'unidad', price: '8.50', stock: 5 }],
      [3, { name: 'Fracción decimal', unit: 'unidad', price: '0.29', stock: 5 }],
    ]);
    const items = [{ product_id: 1, quantity: 3 }, { product_id: 2, quantity: 2 }];
    expect(buildQuote(items, products)).toMatchObject({ currency: 'PEN', total: '102.50' });
    items[0].quantity = 4;
    expect(buildQuote(items, products)).toMatchObject({
      total: '131.00', lines: [{ subtotal: '114.00' }, { subtotal: '17.00' }],
    });
    expect(buildQuote([{ product_id: 3, quantity: 3 }], products).total).toBe('0.87');
  });

  it('detecta cambios de stock aun si el vendedor todavía puede cubrir el pedido', () => {
    const original = [{ productId: 1, quantity: 1, stock: 5, unitPrice: '10.00' }];
    expect(sameQuote(original, [{ ...original[0] }])).toBe(true);
    expect(sameQuote(original, [{ ...original[0], stock: 4 }])).toBe(false);
    expect(sameQuote(original, [{ ...original[0], unitPrice: '10.01' }])).toBe(false);
  });

  it.each(['Confirmo.', 'Sí, confirmo el pedido.', 'CONFIRMO MI PEDIDO'])(
    'reconoce confirmación explícita %s', (message) => expect(isExplicitConfirmation(message)).toBe(true),
  );

  it.each(['Sí', 'No confirmo', '¿Confirmo el pedido?', 'Confirmo el pedido, pero quita una brocha', 'Tal vez'])(
    'rechaza una confirmación ambigua, negativa o condicional %s', (message) => {
      expect(isExplicitConfirmation(message)).toBe(false);
    },
  );

  it('valida datos progresivos y normaliza un celular peruano como cadena', () => {
    expect(orderInputs.customer.parse({ fullName: 'Ana  Pérez', phone: '987 654 321' }))
      .toEqual({ fullName: 'Ana Pérez', phone: '+51987654321' });
    expect(orderInputs.customer.safeParse({ fullName: 'Ana' }).success).toBe(false);
    expect(orderInputs.customer.safeParse({ phone: '658' }).success).toBe(false);
    expect(orderInputs.customer.safeParse({ address: '    ' }).success).toBe(false);
    expect(orderInputs.customer.safeParse({}).success).toBe(false);
  });

  it('solicita los datos faltantes en el texto que verá el cliente', () => {
    const text = summaryText({
      version: 2, lines: [], total: '0.00', customer: { complete: false, missingFields: ['phone', 'address'] },
    });
    expect(text).toMatch(/• Número de celular\n• Dirección de entrega/u);
    expect(text).not.toMatch(/versión|nombre completo/iu);
    expect(text).not.toContain('Confirmo el pedido');
  });

  it('detecta datos no válidos guardados previamente antes de permitir confirmar', () => {
    expect(customerStatus({
      customer_name: 'Nombre Válido', customer_phone: '0123', delivery_address: '   ',
    })).toEqual({ complete: false, missingFields: ['phone', 'address'] });
  });

  it('distingue un fallo de MySQL de un producto inexistente y omite detalles del conector', async () => {
    const persistence = { products: { findBySku: async () => { throw new Error('detalle interno'); } } };
    const service = createOrderService(persistence);
    await expect(service.searchProducts({ query: 'bolsa' })).rejects.toMatchObject({
      code: 'ORDER_STORAGE_UNAVAILABLE', message: expect.not.stringContaining('detalle interno'),
    });
  });
});
