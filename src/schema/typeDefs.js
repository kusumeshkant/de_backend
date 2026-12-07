const typeDefs = `#graphql
  # ── Shared pagination types ───────────────────────────────────────────────────

  type PageMeta {
    hasNext:     Boolean!
    nextCursor:  String
    totalCount:  Int!
  }

  type ProductPage {
    items: [Product!]!
    meta:  PageMeta!
  }

  input ProductFiltersInput {
    brand:        String
    gender:       String
    categoryMain: String
    inStock:      Boolean   # true = stock > 0 only
    lowStock:     Boolean   # true = stock <= reorderLevel only
  }

  type OrderPage {
    items:          [Order!]!
    meta:           PageMeta!
    activeCount:    Int!
    completedCount: Int!
    cancelledCount: Int!
  }

  type UserPage {
    items: [User!]!
    meta:  PageMeta!
  }

  type StorePage {
    items: [Store!]!
    meta:  PageMeta!
  }

  type ProductCategory {
    main: String
    sub: String
  }

  type ProductSize {
    garment: String
    actual: String
  }

  type Product {
    id: ID!
    barcode: String!
    sku: String
    storeId: ID
    name: String!
    description: String
    brand: String
    gender: String
    color: String
    imageUrl: String
    category: ProductCategory
    size: ProductSize
    mrp: Float!
    price: Float!
    stock: Int!
    reorderLevel: Int
    isAvailable: Boolean
  }

  type Store {
    id: ID!
    storeCode: String
    name: String!
    address: String
    imageUrl: String
    latitude: Float
    longitude: Float
    isActive: Boolean
    distanceKm: Float
  }

  # How the customer added a cart line. A hint for exit staff only.
  enum EntryMethod {
    SCAN
    MANUAL
  }

  type OrderItem {
    id: ID                    # line id — exit staff tick lines by this
    barcode: String!
    name: String!
    mrp: Float
    price: Float!
    quantity: Int!
    sku: String
    description: String
    color: String
    size: String
    entryMethod: EntryMethod!
  }

  enum ExitOutcome {
    OK_TO_EXIT
    EXITED
    ALREADY_EXITED
    CANCELLED
    NOT_PAID
    OWN_ORDER
    FLAGGED
    LINES_NOT_VERIFIED
    NOT_FOUND
  }

  # Result of scanning or completing an exit. order is null only for NOT_FOUND.
  type ExitResult {
    outcome: ExitOutcome!
    message: String!
    order: Order
    exitedAt: String
    exitedByName: String
  }

  type StaffAction {
    staffId: String
    staffName: String
    action: String
    timestamp: String
    note: String
  }

  type FlaggedIssue {
    reason: String!
    note: String
    staffId: String
    staffName: String
    timestamp: String!
    resolvedAt: String          # set when an admin clears the flag
    resolvedByName: String
    resolutionNote: String
  }

  type Order {
    id: ID!
    storeId: ID
    storeName: String
    storeCode: String
    total: Float!          # discounted subtotal: total + tax = grandTotal
    tax: Float!
    grandTotal: Float!
    discountAmount: Float
    status: String!
    paymentStatus: String!
    createdAt: String!
    items: [OrderItem!]!
    staffActions: [StaffAction!]!
    flaggedIssue: FlaggedIssue
    completedAt: String
    cancelledAt: String
    # Exit QR content — returned ONLY to the order's owner, and only while the
    # order can still exit; null for everyone else.
    exitQr: String
    exitedAt: String
    exitedByName: String
    exitMethod: String          # qr | manual
    exitReason: String          # manual exits; staff/admin only
    hasOpenFlag: Boolean!
    ageMinutes: Int!            # minutes since the order was paid
  }

  input OrderItemInput {
    barcode: String!
    name: String!
    mrp: Float
    price: Float!
    quantity: Int!
    sku: String
    description: String
    entryMethod: EntryMethod    # optional; omitted = SCAN
  }

  type User {
    id: ID!
    phone: String
    name: String
    email: String
    role: String
    roles: [String!]!
    storeId: ID
  }

  type StaffInvite {
    id: ID!
    email: String!
    name: String!
    storeId: ID!
    storeName: String
    token: String!
    expiresAt: String!
    used: Boolean!
  }

  # What an invitee may learn from their own code — never the code holder's
  # email, the store id, or whether someone else's code exists.
  type InvitePreview {
    storeName: String
    expiresAt: String!
  }

  input StaffInviteInput {
    email: String!
    name: String!
  }

  type Query {
    # Used by scanner — look up a product by barcode within a specific store's inventory
    productByBarcode(barcode: String!, storeId: ID!): Product

    # Used by dashboard — list all stores
    stores: [Store!]!

    # Returns onboarded stores sorted by distance from user's location
    nearbyStores(lat: Float!, lon: Float!): [Store!]!

    # Get a single store by ID
    store(id: ID!): Store

    # Get a store by its store code — public, customer-accessible
    getStoreByCode(code: String!): Store

    # Current user profile (requires Firebase auth)
    me: User

    # App-specific login gate — call on login and cold start.
    # appId: "CUSTOMER" | "STAFF" | "ADMIN"
    # Returns User on success, throws FORBIDDEN if role does not match the app.
    validateAppAccess(appId: String!): User!

    # Order history (requires Firebase auth)
    myOrders: [Order!]!

    # Single order detail (requires Firebase auth)
    order(id: ID!): Order

    # All orders for a store — used by dq_staff (requires Firebase auth)
    storeOrders(storeId: ID!): [Order!]!

    # Look up any order by ID — used by dq_staff QR scan / search (requires Firebase auth)
    orderById(orderId: ID!): Order

    # Exit: what staff see after scanning a customer's exit QR. Read-only.
    # Staff/admin of the order's store; another store's order is NOT_FOUND.
    verifyExit(code: String!): ExitResult!

    # Paid orders that have not exited and are not cancelled, oldest first
    # (staff/admin; platform admin must name the store).
    openPaidOrders(storeId: ID): [Order!]!

    # Admin: all orders across stores, optional filters (requires Firebase auth)
    allOrders(storeId: ID, status: String): [Order!]!

    # Admin: global dashboard stats (requires Firebase auth)
    dashboardStats: DashboardStats!

    # Admin: per-store analytics (requires Firebase auth)
    storeStats(storeId: ID!): StoreStats!

    # Admin: all staff and admin users (requires Firebase auth)
    allStaff: [User!]!

    # Admin: staff members for a specific store (requires Firebase auth)
    storeStaff(storeId: ID!): [User!]!

    # Admin: pending (unused, non-expired) invites for a store (requires Firebase auth)
    pendingInvites(storeId: ID!): [StaffInvite!]!

    # dq_staff: preview an invite before accepting — only for the invited,
    # verified email (requires Firebase auth)
    validateInviteToken(token: String!): InvitePreview!

    # Admin: look up any user by email — used to find and promote a newly registered staff (requires Firebase auth)
    userByEmail(email: String!): User

    # Admin: all products for a store (requires Firebase auth)
    storeProducts(storeId: ID!): [Product!]!

    # Admin: cursor-paginated products — preferred for list screens (requires Firebase auth)
    # first:   page size (default 30, max 100)
    # after:   opaque cursor from previous meta.nextCursor
    # search:  full-text match on name / barcode / brand
    # sortBy:  name | price | stock | createdAt (default: createdAt)
    # sortDir: asc | desc (default: desc for createdAt, asc for others)
    storeProductsPaginated(
      storeId:  ID!
      first:    Int
      after:    String
      search:   String
      sortBy:   String
      sortDir:  String
      filters:  ProductFiltersInput
    ): ProductPage!

    # Admin: cursor-paginated orders (requires Firebase auth)
    allOrdersPaginated(first: Int, after: String, search: String, storeId: ID, status: String): OrderPage!

    # Admin: cursor-paginated staff (requires Firebase auth)
    allStaffPaginated(first: Int, after: String, search: String, storeId: ID): UserPage!

    # Admin: cursor-paginated stores (requires Firebase auth)
    storesPaginated(first: Int, after: String, search: String, storeId: ID): StorePage!

    # Check stock availability before payment — returns names of out-of-stock items (requires Firebase auth)
    validateCartStock(storeId: ID!, items: [OrderItemInput!]!): [String!]!
    uploadLogs(storeId: ID!): [UploadLog!]!

    # Store-level analytics — top products, daily revenue, KPIs (requires Firebase auth)
    storeAnalytics(storeId: ID): StoreAnalytics!

    # Customer retention — returning customers, retention rate, new vs repeat (requires Firebase auth)
    customerRetention(storeId: ID): CustomerRetentionStats!

    # Staff performance — orders completed, cancellations, flags, avg fulfillment time per staff member
    staffPerformance(storeId: ID): [StaffPerformanceStat!]!

    # Basket abandonment — cart checks that never converted to an order (requires Firebase auth)
    basketAbandonment(storeId: ID): BasketAbandonmentStats!

    # Customer LTV projection — avg spend, order frequency, active lifespan, top 10 customers (requires Firebase auth)
    customerLTV(storeId: ID): CustomerLTVStats!

    # Monthly revenue breakdown for a given year — 12 months returned always (requires Firebase auth)
    monthlyRevenue(storeId: ID, year: Int): [MonthlyRevenueStat!]!

    # Subscription: all publicly visible plans (no auth required)
    availablePlans: [SubscriptionPlan!]!

    # Subscription: current subscription for a store (requires admin auth)
    storeSubscription(storeId: ID!): StoreSubscription

    # Subscription: feature access map — what this store can use (requires admin auth)
    featureAccessMap(storeId: ID!): FeatureAccessMap!

    # Subscription: remaining usage for a specific limit key (requires admin auth)
    planUsage(storeId: ID!, limitKey: String!): PlanUsage!

    # ── Permissions ───────────────────────────────────────────────────────────
    # Staff: current permissions for this staff member in this store
    myPermissions(storeId: ID!): StaffPermission!
    # Staff: history of all permission requests submitted by this staff
    myPermissionRequests(storeId: ID!): [PermissionRequest!]!
    # Admin: all pending requests waiting for review
    pendingPermissionRequests(storeId: ID!): [PermissionRequest!]!
    # Admin: all requests (optionally filtered by status)
    allPermissionRequests(storeId: ID!, status: String): [PermissionRequest!]!
    # Admin: view a specific staff member's granted permissions
    staffPermissions(staffId: ID!, storeId: ID!): StaffPermission!

    # ── Audit Logs ────────────────────────────────────────────────────────────
    discountLogs(storeId: ID!, limit: Int, offset: Int): [DiscountLog!]!
    productChangeLogs(storeId: ID!, limit: Int, offset: Int): [ProductChangeLog!]!
  }

  type RazorpayOrder {
    id: String!
    amount: Int!
    currency: String!
    # Razorpay key the order was created with — open checkout with this key.
    keyId: String
  }

  # ── Bulk Upload ──────────────────────────────────────────────────────────────

  input BulkProductInput {
    barcode:      String!
    sku:          String
    name:         String!
    brand:        String
    gender:       String
    color:        String
    categoryMain: String
    categorySub:  String
    sizeGarment:  String
    sizeActual:   String
    mrp:          Float
    price:        Float!
    stock:        Int!
  }

  type BulkProductError {
    barcode: String!
    message: String!
  }

  type BulkUpsertResult {
    created:  Int!
    updated:  Int!
    skipped:  Int!
    errors:   [BulkProductError!]!
  }

  type UploadLog {
    id:             ID!
    storeId:        ID!
    storeName:      String
    uploadedBy:     ID
    uploadedByName: String!
    fileName:       String!
    uploadedAt:     String!
    totalRows:      Int!
    totalColumns:   Int!
    created:        Int!
    updated:        Int!
    skipped:        Int!
    errorCount:     Int!
    errors:         [BulkProductError!]!
  }

  type Mutation {
    # Customer self-registration — adds 'customer' role to an authenticated user.
    # Safe to call from the DQ App signup flow when a staff or admin account
    # wants to also shop as a customer. Customer is the lowest-privilege role.
    registerAsCustomer: User!

    # Admin self-registration — adds 'admin' to roles on first signup via dq_admin app
    registerAdmin: User!

    # Upgrade existing user to admin and link their store (called after store creation)
    upgradeToAdmin(storeId: ID!): User!

    # Update user profile fields — name, phone, email (requires Firebase auth)
    updateProfile(name: String, phone: String, email: String): User!

    # Register/refresh FCM token for push notifications (requires Firebase auth)
    updateFcmToken(token: String!): Boolean!

    # Step 1: Create Razorpay order to initiate payment (requires Firebase auth).
    # Server recomputes the total from live catalogue prices — the client never
    # controls the payment amount.
    createRazorpayOrder(storeId: ID!, items: [OrderItemInput!]!, discountCode: String): RazorpayOrder!

    # Step 2: Verify payment and save order in DB (requires Firebase auth)
    # Only the three razorpay* values are used. The order — store, items,
    # totals, discount — is built from the server's record of what was paid
    # for. storeId, items, total, tax, grandTotal and discountCode are accepted
    # for older clients and IGNORED. A repeat call returns the same order.
    createOrder(
      storeId: ID
      items: [OrderItemInput!]
      total: Float
      tax: Float
      grandTotal: Float
      razorpayOrderId: String!
      razorpayPaymentId: String!
      razorpaySignature: String!
      discountCode: String
    ): Order!

    # Update order status — called by dq_staff (requires Firebase auth)
    # Allowed: pending → preparing → ready, and pending/preparing/ready → cancelled
    # (not after exit). 'completed' is refused: orders complete at the exit.
    updateOrderStatus(orderId: ID!, status: String!): Order!

    # Exit by QR: every line must be ticked; single use. A retry with the same
    # requestId returns EXITED again; any other request gets ALREADY_EXITED.
    completeExit(code: String!, verifiedLineIds: [ID!]!, requestId: String!): ExitResult!

    # Exit from the open-paid-orders list (no QR). Reason required; recorded as a manual exit.
    completeManualExit(orderId: ID!, reason: String!, verifiedLineIds: [ID!]!, requestId: String!): ExitResult!

    # Admin of the order's store only: resolve an open flag so the order can exit.
    clearOrderFlag(orderId: ID!, note: String!): Order!

    # Flag an issue on an order — called by dq_staff (requires Firebase auth)
    # reasons: wrong_items | payment_mismatch | customer_absent | other
    flagOrderIssue(orderId: ID!, reason: String!, note: String): Order!

    # Admin: store CRUD (requires Firebase auth)
    createStore(name: String!, address: String!, lat: Float!, lon: Float!, storeCode: String): Store!
    updateStore(id: ID!, name: String, address: String, lat: Float, lon: Float, storeCode: String, isActive: Boolean): Store!
    deleteStore(id: ID!): Boolean!

    # Admin: product CRUD (requires Firebase auth)
    createProduct(
      storeId: ID!
      barcode: String!
      sku: String
      name: String!
      description: String
      brand: String
      gender: String
      color: String
      categoryMain: String
      categorySub: String
      sizeGarment: String
      sizeActual: String
      mrp: Float
      price: Float!
      stock: Int!
      reorderLevel: Int
    ): Product!
    updateProduct(
      id: ID!
      sku: String
      name: String
      description: String
      brand: String
      gender: String
      color: String
      categoryMain: String
      categorySub: String
      sizeGarment: String
      sizeActual: String
      mrp: Float
      price: Float
      stock: Int
      reorderLevel: Int
      isAvailable: Boolean
    ): Product!
    deleteProduct(id: ID!): Boolean!

    # Admin: bulk upsert products from Excel upload (requires Firebase auth)
    # Upserts by barcode within the store — creates new or updates existing
    bulkUpsertProducts(storeId: ID!, products: [BulkProductInput!]!, fileName: String, totalRows: Int, totalColumns: Int): BulkUpsertResult!

    # Admin: set user role and optional storeId (requires Firebase auth)
    updateUserRole(userId: ID!, role: String!, storeId: ID): User!

    # Admin: invite a staff member by email — sends invite email with code (requires Firebase auth)
    inviteStaff(email: String!, name: String!, storeId: ID!): StaffInvite!

    # Admin: bulk invite staff from Excel upload (requires Firebase auth)
    bulkInviteStaff(invites: [StaffInviteInput!]!, storeId: ID!): [StaffInvite!]!

    # Admin: cancel a pending invite (requires Firebase auth)
    cancelInvite(inviteId: ID!): Boolean!

    # Admin: remove staff from store — resets role to customer (requires Firebase auth)
    removeStaff(userId: ID!): Boolean!

    # dq_staff: accept an invite code — links an existing account to the store.
    # Requires a verified email matching the invite (requires Firebase auth)
    acceptInvite(token: String!): User!

    # dq_staff Register screen: creates the account as staff of the inviting
    # store. Requires a verified email matching the invite (requires Firebase auth)
    registerStaffWithInvite(token: String!, name: String): User!

    # Subscription: cancel current subscription (requires admin auth)
    cancelSubscription(storeId: ID!, cancelReason: String): StoreSubscription!

    # Subscription: admin override — grant a store elevated plan access for N days (requires admin auth)
    setAdminSubscriptionOverride(storeId: ID!, planName: String!, days: Int!, overrideReason: String): StoreSubscription!

    # Subscription: expiry sweep — moves lapsed trial/active stores into grace period,
    # and lapsed grace-period stores into expired. Restricted to platform admins
    # (users with no storeId). Intended to be called by a scheduler (cron/Container
    # App job/GitHub Actions), not by store-facing UI.
    runSubscriptionExpirySweep: SubscriptionExpirySweepResult!

    # Subscription purchase — Step 1: create a Razorpay order for a plan upgrade (requires admin auth)
    createSubscriptionOrder(storeId: ID!, planName: String!, billingCycle: String!): RazorpayOrder!

    # Subscription purchase — Step 2: verify payment signature and activate the plan (requires admin auth)
    confirmSubscriptionPayment(
      storeId: ID!
      planName: String!
      billingCycle: String!
      razorpayOrderId: String!
      razorpayPaymentId: String!
      razorpaySignature: String!
    ): StoreSubscription!
  }

  type ProductStat {
    name: String!
    barcode: String!
    totalSold: Int!
    revenue: Float!
  }

  type DailyRevenueStat {
    date: String!
    revenue: Float!
    orders: Int!
  }

  type DiscountedProduct {
    name: String!
    barcode: String!
    avgDiscount: Float!
    totalSold: Int!
  }

  type HourStat {
    hour: Int!
    orders: Int!
    revenue: Float!
  }

  type DayStat {
    day: String!
    dayIndex: Int!
    orders: Int!
    revenue: Float!
  }

  type StoreAnalytics {
    totalRevenue: Float!
    totalOrders: Int!
    completedOrders: Int!
    cancelledOrders: Int!
    avgOrderValue: Float!
    avgItemsPerOrder: Float!
    totalUnitsSold: Int!
    thisWeekRevenue: Float!
    lastWeekRevenue: Float!
    lowStockCount: Int!
    topProducts: [ProductStat!]!
    dailyRevenue: [DailyRevenueStat!]!
    avgFulfillmentTime: Float
    avgFulfillmentTimeToday: Float
    peakHours: [HourStat!]!
    peakDays: [DayStat!]!
    avgDiscountDepth: Float
    topDiscountedProducts: [DiscountedProduct!]!
  }

  type BasketAbandonmentStats {
    totalChecks: Int!
    convertedChecks: Int!
    abandonedChecks: Int!
    abandonmentRate: Float!
    conversionRate: Float!
    thisWeekAbandonmentRate: Float!
    lastWeekAbandonmentRate: Float!
  }

  type StaffPerformanceStat {
    staffId: String!
    staffName: String!
    ordersCompleted: Int!
    ordersCancelled: Int!
    flagsRaised: Int!
    totalOrdersHandled: Int!
    avgFulfillmentTime: Float
    cancellationRate: Float!
  }

  type MonthlyRevenueStat {
    month: Int!
    year: Int!
    revenue: Float!
    orders: Int!
  }

  type CustomerRetentionStats {
    totalCustomers: Int!
    returningCustomers: Int!
    retentionRate: Float!
    avgRepeatIntervalDays: Float
    newCustomersThisWeek: Int!
    newCustomersLastWeek: Int!
  }

  type TopCustomerStat {
    userId: String!
    name: String!
    phone: String
    totalSpend: Float!
    totalOrders: Int!
  }

  type CustomerLTVStats {
    totalCustomers: Int!
    avgRevenuePerCustomer: Float!
    avgOrdersPerCustomer: Float!
    avgDaysActive: Float
    projectedMonthlyLTV: Float
    topCustomers: [TopCustomerStat!]!
  }

  type StoreRevenue {
    store: Store
    revenue: Float!
    orderCount: Int!
  }

  type DashboardStats {
    totalRevenue: Float!
    totalOrders: Int!
    pendingOrders: Int!
    completedOrders: Int!
    activeStores: Int!
    topStores: [StoreRevenue!]!
    recentOrders: [Order!]!
    thisWeekOrders: Int!
    lastWeekOrders: Int!
    orderGrowthRate: Float
    thisWeekRevenue: Float!
    lastWeekRevenue: Float!
    revenueGrowthRate: Float
  }

  type StoreStats {
    store: Store
    totalRevenue: Float!
    totalOrders: Int!
    pendingOrders: Int!
    completedOrders: Int!
    recentOrders: [Order!]!
  }

  # ── Subscription / Plan types ────────────────────────────────────────────────

  type PlanPrice {
    monthly: Float!
    annual: Float!
  }

  type PlanFeatures {
    coupons: Boolean!
    analytics: Boolean!
    bulkUpload: Boolean!
    advancedReports: Boolean!
    staffPerformanceAnalytics: Boolean!
    customerLtvAnalytics: Boolean!
    prioritySupport: Boolean!
    customBranding: Boolean!
    exportData: Boolean!
  }

  type PlanLimits {
    maxStaff: Int!
    maxOrdersPerMonth: Int!
    maxStores: Int!
  }

  type SubscriptionPlan {
    id: ID!
    name: String!
    displayName: String!
    description: String!
    price: PlanPrice!
    features: PlanFeatures!
    limits: PlanLimits!
    trialDays: Int!
    graceDays: Int!
    isRecommended: Boolean!
    isCustomPricing: Boolean!
    displayOrder: Int!
  }

  type UsageCounters {
    staffCount: Int!
    ordersThisMonth: Int!
    storeCount: Int!
    lastCountedAt: String
  }

  type StoreSubscription {
    id: ID!
    storeId: ID!
    plan: SubscriptionPlan!
    status: String!
    billingCycle: String!
    currentPeriodStart: String
    currentPeriodEnd: String
    trialEndsAt: String
    gracePeriodEndsAt: String
    nextBillingAt: String
    cancelledAt: String
    cancelReason: String
    autoRenew: Boolean!
    isAdminOverride: Boolean!
    overrideExpiresAt: String
    usageCounters: UsageCounters!
  }

  type SubscriptionExpirySweepResult {
    enteredGracePeriod: [ID!]!
    expired: [ID!]!
    errorCount: Int!
  }

  type PlanUsage {
    limitKey: String!
    used: Int!
    limit: Int!
    remaining: Int!
    isUnlimited: Boolean!
  }

  type FeatureAccessMap {
    coupons: Boolean!
    analytics: Boolean!
    bulkUpload: Boolean!
    advancedReports: Boolean!
    staffPerformanceAnalytics: Boolean!
    customerLtvAnalytics: Boolean!
    prioritySupport: Boolean!
    customBranding: Boolean!
    exportData: Boolean!
  }

  # ── Permission System ─────────────────────────────────────────────────────────

  type StaffPermission {
    id: ID
    staffId: ID!
    storeId: ID!
    canDiscount: Boolean!
    maxDiscountPercent: Float!
    canEditProductInfo: Boolean!
    canAddProduct: Boolean!
    canDeleteProduct: Boolean!
    canBulkUploadProducts: Boolean!
    grantedAt: String
    notes: String
  }

  type PermissionRequest {
    id: ID!
    staffId: ID!
    staffName: String!
    staffEmail: String
    storeId: ID!
    requestType: String!
    reason: String!
    requestedMaxDiscountPercent: Float
    requestedProductPerms: [String!]
    status: String!
    reviewedBy: ID
    reviewedAt: String
    reviewNote: String
    grantedMaxDiscountPercent: Float
    grantedProductPerms: [String!]
    createdAt: String!
  }

  type DiscountCodeResult {
    id: ID!
    code: String!
    discountPercent: Float!
    expiresAt: String!
    generatedByName: String!
  }

  type DiscountValidation {
    valid: Boolean!
    discountPercent: Float!
    discountAmount: Float!
    finalAmount: Float!
    generatedByName: String!
    expiresAt: String!
  }

  type DiscountLog {
    id: ID!
    orderId: ID!
    staffId: ID!
    staffName: String!
    discountCode: String!
    discountPercent: Float!
    originalAmount: Float!
    discountAmount: Float!
    finalAmount: Float!
    appliedAt: String!
  }

  type ProductChangeLog {
    id: ID!
    productId: ID
    storeId: ID!
    barcode: String
    changedByName: String!
    changedByRole: String!
    changeType: String!
    changedFields: [String!]!
    oldValues: String
    newValues: String
    createdAt: String!
  }

  # ── Permission Mutations ──────────────────────────────────────────────────────

  extend type Mutation {
    # Staff: submit a new permission request
    requestPermission(
      storeId: ID!
      requestType: String!
      reason: String!
      requestedMaxDiscountPercent: Float
      requestedProductPerms: [String!]
    ): PermissionRequest!

    # Admin: approve a pending request (can grant less than requested)
    approvePermissionRequest(
      requestId: ID!
      reviewNote: String
      grantedMaxDiscountPercent: Float
      grantedProductPerms: [String!]
    ): PermissionRequest!

    # Admin: reject a pending request
    rejectPermissionRequest(
      requestId: ID!
      reviewNote: String
    ): PermissionRequest!

    # Admin: revoke a granted permission (permissionType: discount|product_edit|bulk_upload)
    revokeStaffPermission(
      staffId: ID!
      storeId: ID!
      permissionType: String!
    ): StaffPermission

    # Approved staff: generate a one-time discount code for a customer
    generateDiscountCode(
      storeId: ID!
      discountPercent: Float!
    ): DiscountCodeResult!

    # Customer: validate a discount code before initiating Razorpay payment
    validateDiscountCode(
      code: String!
      storeId: ID!
      subtotal: Float!
    ): DiscountValidation!
  }
`;

module.exports = typeDefs;
