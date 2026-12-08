import type { EntityKind, SchemaField } from "../../src/investors/bank/types";

/**
 * A copy of Airwallex's beneficiary schema (USD over SWIFT) for the four countries the product launched with, taken from the
 * Airwallex sandbox's beneficiary_api_schemas/generate answer and reduced to the fields we model. Test data only: the fake
 * Airwallex (tests/helpers/fakeAirwallex.ts) answers schema and validate calls from it. The application itself asks Airwallex
 * nothing about a country's fields: its own required list is the same everywhere (src/investors/bank/requirements.ts).
 */
export const FALLBACK_BENEFICIARY_SCHEMAS: Record<string, Record<EntityKind, SchemaField[]>> = {
  "GB": {
    "PERSONAL": [
      {
        "key": "first_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "last_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "iban",
        "required": true,
        "pattern": "^GB[0-9]{2}[a-zA-Z0-9]{18}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^([Gg][Ii][Rr] 0[Aa]{2})|((([A-Za-z][0-9]{1,2})|(([A-Za-z][A-Ha-hJ-Yj-y][0-9]{1,2})|(([A-Za-z][0-9][A-Za-z])|([A-Za-z][A-Ha-hJ-Yj-y][0-9]?[A-Za-z])))) ?[0-9][A-Za-z]{2})$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ],
    "COMPANY": [
      {
        "key": "company_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,100}$"
      },
      {
        "key": "iban",
        "required": true,
        "pattern": "^GB[0-9]{2}[a-zA-Z0-9]{18}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^([Gg][Ii][Rr] 0[Aa]{2})|((([A-Za-z][0-9]{1,2})|(([A-Za-z][A-Ha-hJ-Yj-y][0-9]{1,2})|(([A-Za-z][0-9][A-Za-z])|([A-Za-z][A-Ha-hJ-Yj-y][0-9]?[A-Za-z])))) ?[0-9][A-Za-z]{2})$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ]
  },
  "AE": {
    "PERSONAL": [
      {
        "key": "first_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "last_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "iban",
        "required": true,
        "pattern": "^AE[0-9]{2}[a-zA-Z0-9]{19}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ],
    "COMPANY": [
      {
        "key": "company_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,100}$"
      },
      {
        "key": "iban",
        "required": true,
        "pattern": "^AE[0-9]{2}[a-zA-Z0-9]{19}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ]
  },
  "PK": {
    "PERSONAL": [
      {
        "key": "first_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "last_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "iban",
        "required": true,
        "pattern": "^PK[0-9]{2}[a-zA-Z0-9]{20}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^\\d{5}$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ],
    "COMPANY": [
      {
        "key": "company_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,100}$"
      },
      {
        "key": "iban",
        "required": true,
        "pattern": "^PK[0-9]{2}[a-zA-Z0-9]{20}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^\\d{5}$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ]
  },
  "KE": {
    "PERSONAL": [
      {
        "key": "first_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "last_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      },
      {
        "key": "swift_code",
        "required": true,
        "pattern": "^[A-Z]{4}KE[A-Z0-9]{2}([A-Z0-9]{3})?$"
      },
      {
        "key": "account_number",
        "required": true,
        "pattern": "^[0-9A-Za-z]{1,50}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^\\d{5}$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ],
    "COMPANY": [
      {
        "key": "company_name",
        "required": true,
        "pattern": "^[\\s\\S]{1,100}$"
      },
      {
        "key": "swift_code",
        "required": true,
        "pattern": "^[A-Z]{4}KE[A-Z0-9]{2}([A-Z0-9]{3})?$"
      },
      {
        "key": "account_number",
        "required": true,
        "pattern": "^[0-9A-Za-z]{1,50}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^\\d{5}$"
      },
      {
        "key": "street_address",
        "required": true,
        "pattern": "(^(?!\\d+$))^[\\s\\S]{5,200}$"
      },
      {
        "key": "city",
        "required": true,
        "pattern": "^[\\s\\S]{1,50}$"
      }
    ]
  }
};
