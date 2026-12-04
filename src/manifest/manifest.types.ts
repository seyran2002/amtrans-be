export interface ManifestCountryInfo {
  id: string;
  enName: string | null;
  hyName: string | null;
  ruName: string | null;
  icon: string | null;
}

export interface ManifestOfficeInfo {
  id: string;
  city: string;
  province: string;
  postalCode: string | null;
  fullAddress: string;
  phone: string;
  country: ManifestCountryInfo | null;
}

export interface ManifestSender {
  isIndividual: boolean;
  name: string | null;
  phoneNumber: string | null;
  documentNumber: string | null;
  taxpayerId: string | null;
}

export interface ManifestRecipient {
  name: string | null;
  phoneNumber: string | null;
}

export interface ManifestItem {
  id: string;
  name: string;
  price: string | null; // e.g. "100 AMD", "120 USD", or null when price is absent
  weightKg: number;
  tnVedCode: string | null;
}

export interface ManifestWaybill {
  orderId: string;
  waybillNumber: string; // Order.trackingNumber
  sender: ManifestSender;
  recipient: ManifestRecipient;
  items: ManifestItem[];
  quantity: number; // order.packages.length
  weightKg: number; // sum of product weights in kg
  comment: string | null;
  createdAt: Date;
}

export interface ManifestSummary {
  waybillCount: number;
  totalQuantity: number;
  totalWeightKg: number;
}

export interface ManifestResponse {
  fromCountry: ManifestCountryInfo;
  toCountry: ManifestCountryInfo;
  status: 'AIRPORT';
  generatedAt: string;
  summary: ManifestSummary;
  waybills: ManifestWaybill[];
}
