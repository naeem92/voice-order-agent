// Sample menu, seeded into the database on first run. Prices are whole PKR.
// A product with variations has no price of its own: the chosen variation's price is used.
export const RESTAURANT = { name: 'Dastarkhwan Kitchen', nameUr: 'دسترخوان کچن' };
export const PRICING = { deliveryFee: 150, freeDeliveryFrom: 2500, taxRate: 0.16 };

// Order-level offers. The single best matching active offer is applied. fulfillment: null = any.
export const SAMPLE_OFFERS = [
  { id: 'big-order-10', title: '10% off orders of Rs 3,000 or more', titleUr: 'تین ہزار روپے یا زیادہ کے آرڈر پر دس فیصد رعایت', type: 'percent', value: 10, minSubtotal: 3000, fulfillment: null, active: true },
  { id: 'pickup-100', title: 'Rs 100 off pickup orders of Rs 1,000 or more', titleUr: 'ایک ہزار روپے یا زیادہ کے پک اپ آرڈر پر سو روپے رعایت', type: 'flat', value: 100, minSubtotal: 1000, fulfillment: 'pickup', active: true },
];

export const SAMPLE_MENU = [
  {
    id: 'chicken-biryani', popular: true, name: 'Chicken Biryani', nameUr: 'چکن بریانی', category: 'Rice',
    description: 'Spicy Karachi-style biryani with tender chicken, potato and fragrant basmati rice.',
    price: 0, available: true,
    variations: [{ id: 'half', name: 'Half', price: 450 }, { id: 'full', name: 'Full', price: 850 }],
    addons: [{ id: 'raita', name: 'Raita', price: 80 }, { id: 'salad', name: 'Salad', price: 60 }, { id: 'extra-chicken', name: 'Extra chicken piece', price: 250 }],
  },
  {
    id: 'beef-pulao', name: 'Beef Pulao', nameUr: 'بیف پلاؤ', category: 'Rice',
    description: 'Mild yakhni pulao cooked with slow-simmered beef.',
    price: 0, available: true,
    variations: [{ id: 'half', name: 'Half', price: 500 }, { id: 'full', name: 'Full', price: 950 }],
    addons: [{ id: 'raita', name: 'Raita', price: 80 }, { id: 'salad', name: 'Salad', price: 60 }],
  },
  {
    id: 'chicken-karahi', popular: true, name: 'Chicken Karahi', nameUr: 'چکن کڑاہی', category: 'Karahi',
    description: 'Tomato and green chilli karahi cooked fresh in a wok. Full serves 3 to 4.',
    price: 0, available: true,
    variations: [{ id: 'half', name: 'Half', price: 1100 }, { id: 'full', name: 'Full', price: 2100 }],
    addons: [{ id: 'butter', name: 'Extra butter', price: 150 }, { id: 'cream', name: 'Fresh cream', price: 120 }],
  },
  {
    id: 'seekh-kebab', name: 'Seekh Kebab (4 pcs)', nameUr: 'سیخ کباب', category: 'BBQ',
    description: 'Four charcoal-grilled beef seekh kebabs.',
    price: 650, available: true, variations: [],
    addons: [{ id: 'mint-chutney', name: 'Mint chutney', price: 50 }],
  },
  {
    id: 'zinger-burger', popular: true, name: 'Zinger Burger', nameUr: 'زنگر برگر', category: 'Fast Food',
    description: 'Crispy fried chicken fillet burger with mayo and lettuce. Combo adds regular fries and a drink.',
    price: 0, available: true,
    variations: [{ id: 'single', name: 'Single', price: 550 }, { id: 'combo', name: 'Combo', price: 850 }],
    addons: [{ id: 'cheese', name: 'Cheese slice', price: 100 }, { id: 'extra-patty', name: 'Extra patty', price: 300 }],
  },
  {
    id: 'fries', name: 'French Fries', nameUr: 'فرنچ فرائز', category: 'Fast Food',
    description: 'Salted crispy fries.',
    price: 0, available: true,
    variations: [{ id: 'regular', name: 'Regular', price: 300 }, { id: 'large', name: 'Large', price: 450 }],
    addons: [{ id: 'masala', name: 'Masala seasoning', price: 30 }],
  },
  {
    id: 'naan', name: 'Naan', nameUr: 'نان', category: 'Bread',
    description: 'Fresh tandoori naan.',
    price: 0, available: true,
    variations: [{ id: 'plain', name: 'Plain', price: 40 }, { id: 'roghni', name: 'Roghni', price: 60 }, { id: 'garlic', name: 'Garlic', price: 90 }],
    addons: [],
  },
  {
    id: 'soft-drink', name: 'Soft Drink (345 ml)', nameUr: 'کولڈ ڈرنک', category: 'Drinks',
    description: 'Chilled can.',
    price: 0, available: true,
    variations: [{ id: 'cola', name: 'Cola', price: 120 }, { id: 'lemon-lime', name: 'Lemon-lime', price: 120 }, { id: 'orange', name: 'Orange', price: 120 }],
    addons: [],
  },
  {
    id: 'mango-lassi', name: 'Mango Lassi', nameUr: 'مینگو لسی', category: 'Drinks',
    description: 'Sweet yoghurt drink blended with mango. Seasonal.',
    price: 350, available: false, variations: [], addons: [],
  },
  {
    id: 'gulab-jamun', name: 'Gulab Jamun (2 pcs)', nameUr: 'گلاب جامن', category: 'Dessert',
    description: 'Two warm gulab jamun in sugar syrup.',
    price: 200, available: true, variations: [], addons: [],
  },
];
