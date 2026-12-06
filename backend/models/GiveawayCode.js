const mongoose = require('mongoose');

const giveawayCodeSchema = new mongoose.Schema({
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    // Size in GB — 1, 2, 3, 4, or 5
    bundleGB: { type: Number, required: true, default: 1 },
    // How it was created: 'manual' | 'referral_order' | 'loyalty_5gb' | 'loyalty_10gb'
    source: { type: String, default: 'manual' },
    // Whether the code has been claimed
    used: { type: Boolean, default: false },
    usedAt: { type: Date, default: null },
    // The phone number that claimed it
    claimedBy: { type: String, default: null },
    // The user/order that triggered auto-generation (if any)
    triggeredByUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    triggeredByOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    // Whether the admin has delivered the data
    delivered: { type: Boolean, default: false },
    deliveredAt: { type: Date, default: null },
    // Optional expiry date (null = never expires)
    expiresAt: { type: Date, default: null },
    // Optional note from admin
    note: { type: String, default: '' },
}, { timestamps: true });

// Index for fast code lookup
giveawayCodeSchema.index({ code: 1 });
giveawayCodeSchema.index({ used: 1, delivered: 1 });
giveawayCodeSchema.index({ triggeredByUserId: 1 });

module.exports = mongoose.model('GiveawayCode', giveawayCodeSchema);
