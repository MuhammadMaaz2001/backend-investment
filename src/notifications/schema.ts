import { z } from "zod";
import { NOTIFICATION_LINK_TYPES } from "./rules";

export const listNotificationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  before: z.string().min(1).max(200).optional().meta({ description: "Page with the previous page's `nextCursor`." }),
});
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;

export const notificationIdParamsSchema = z.object({ id: z.string().uuid() });

// --- Response shapes (openapi only) ---

export const notificationItemEntity = z.object({
  id: z.string().uuid(),
  type: z.string().meta({ description: "The event, e.g. investment.activated. Stable: safe to switch an icon on." }),
  title: z.string(),
  text: z.string().meta({ description: "One short sentence for a person; never an amount, a name or an account." }),
  link: z
    .object({
      type: z.enum(NOTIFICATION_LINK_TYPES).meta({ description: "The kind of record the item opens; each audience only receives the kinds its own pages show (an admin's report item is `report`, opened from Reports)." }),
      id: z.string().uuid(),
    })
    .nullable()
    .meta({ description: "What opening the item should show; null when it points at nothing in particular." }),
  read: z.boolean(),
  createdAt: z.string().meta({ description: "ISO 8601." }),
});

export const listNotificationsResponseSchema = z.object({
  items: z.array(notificationItemEntity),
  nextCursor: z.string().nullable(),
  unreadCount: z.number().int().min(0),
});
export const unreadCountResponseSchema = z.object({ unreadCount: z.number().int().min(0) });
export const markReadResponseSchema = z.object({ notification: notificationItemEntity, unreadCount: z.number().int().min(0) });
export const markAllReadResponseSchema = z.object({ marked: z.number().int().min(0), unreadCount: z.literal(0) });

// --- Email settings (notifications/preferences.ts) and the email's "stop these emails" link (notifications/unsubscribe.ts) ---

export const investorPreferencesSchema = z.object({
  updatesByEmail: z.boolean().meta({ description: "Also email me about updates (payments, payouts, statements, support replies). Security and account emails are always sent." }),
});
export type InvestorPreferencesInput = z.infer<typeof investorPreferencesSchema>;

export const ADMIN_EMAIL_DELIVERY = ["immediate", "daily_digest"] as const;
export const adminPreferencesSchema = z.object({
  emailDelivery: z.enum(ADMIN_EMAIL_DELIVERY).meta({ description: "How emails about work waiting for you arrive: each at once, or one summary a day. Alerts always arrive at once." }),
});
export type AdminPreferencesInput = z.infer<typeof adminPreferencesSchema>;

const unsubscribeTokenField = z.string().min(1).max(500).meta({ description: "The token from the email's link, as given." });
export const unsubscribeBodySchema = z.object({ token: unsubscribeTokenField });
export const unsubscribeQuerySchema = z.object({ token: unsubscribeTokenField });

export const investorPreferencesResponseSchema = z.object({
  updatesByEmail: z.boolean(),
  alwaysEmailed: z.array(z.string()).meta({ description: "What is emailed whatever the setting says, written for the investor." }),
});
export const adminPreferencesResponseSchema = z.object({
  emailDelivery: z.enum(ADMIN_EMAIL_DELIVERY),
  digestTimeUtc: z.string().meta({ description: "When the daily summary is sent, HH:MM in UTC." }),
});
