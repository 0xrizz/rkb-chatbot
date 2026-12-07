export interface InvoiceLineItem {
  readonly sku: string;
  readonly description: string;
  readonly qty: number;
  readonly unitPriceIdr: number;
  readonly subtotalIdr: number;
  readonly grind_size?: string | null;
}

export interface InvoiceGenerateRequest {
  readonly invoiceNumber: string;
  readonly orderId: string;
  readonly paymentTimestamp: string;
  readonly paymentMethod: "Dynamic QRIS";
  readonly settlementRefId: string;
  readonly customerName: string;
  readonly telegramHandleOrId: string;
  readonly customerEmail?: string | null;
  readonly shipping_address?: string | null;
  readonly items: readonly InvoiceLineItem[];
  readonly subtotalIdr: number;
  readonly uniqueCode: number;
  readonly grandTotalIdr: number;
  readonly settled: boolean;
}

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_${string}`;
  readonly traceId: string;
}

export interface PdfEnv {
  readonly INVOICE_API_SECRET: string;
}
