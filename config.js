// Baby Central gift money — public config only. NO secrets here, ever.
window.GIFT_CONFIG = {
  // Same Supabase project as registry/kiosk; function not deployed yet.
  apiBase: "https://sywoefzcfpeazlfdgltk.supabase.co/functions/v1/gift-money",
  storeName: "Baby Central",
  storePhone: "718-372-2229",
  minAmount: 10,
  maxAmount: 1000,
  presets: [25, 50, 100, 150, 250, 500]
};
