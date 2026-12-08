import type { SchemaField } from "../../src/investors/bank/types";

// Airwallex beneficiary schemas (USD over SWIFT), copied from the sandbox's own answers and reduced to
// the fields the API uses. The fake Airwallex (tests/helpers/fakeAirwallex.ts) serves these; a country
// outside GB/AE/PK/KE (DE, US) is here on purpose, to prove the form and the validation are not limited
// to the four launch countries.
export const SANDBOX_SCHEMAS: Record<string, Record<"PERSONAL" | "COMPANY", SchemaField[]>> = {
  "DE": {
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
        "pattern": "^DE[0-9]{2}[a-zA-Z0-9]{18}$"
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
        "pattern": "^DE[0-9]{2}[a-zA-Z0-9]{18}$"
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
  "US": {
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
        "pattern": "^[A-Z]{4}US[A-Z0-9]{2}([A-Z0-9]{3})?$"
      },
      {
        "key": "account_number",
        "required": true,
        "pattern": "^[0-9A-Za-z]{1,26}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^[0-9]{5}(?:-[0-9]{4})?$"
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
      },
      {
        "key": "state",
        "required": true,
        "pattern": "US-AK|US-AL|US-AR|US-AS|US-AZ|US-CA|US-CO|US-CT|US-DC|US-DE|US-FL|US-GA|US-GU|US-HI|US-IA|US-ID|US-IL|US-IN|US-KS|US-KY|US-LA|US-MA|US-MD|US-ME|US-MI|US-MN|US-MO|US-MP|US-MS|US-MT|US-NC|US-ND|US-NE|US-NH|US-NJ|US-NM|US-NV|US-NY|US-OH|US-OK|US-OR|US-PA|US-PR|US-RI|US-SC|US-SD|US-TN|US-TX|US-UM|US-UT|US-VA|US-VI|US-VT|US-WA|US-WI|US-WV|US-WY"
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
        "pattern": "^[A-Z]{4}US[A-Z0-9]{2}([A-Z0-9]{3})?$"
      },
      {
        "key": "account_number",
        "required": true,
        "pattern": "^[0-9A-Za-z]{1,26}$"
      },
      {
        "key": "account_name",
        "required": true,
        "pattern": "^(?!\\d+$)[\\s\\S]{2,200}$"
      },
      {
        "key": "postcode",
        "required": true,
        "pattern": "^[0-9]{5}(?:-[0-9]{4})?$"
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
      },
      {
        "key": "state",
        "required": true,
        "pattern": "US-AK|US-AL|US-AR|US-AS|US-AZ|US-CA|US-CO|US-CT|US-DC|US-DE|US-FL|US-GA|US-GU|US-HI|US-IA|US-ID|US-IL|US-IN|US-KS|US-KY|US-LA|US-MA|US-MD|US-ME|US-MI|US-MN|US-MO|US-MP|US-MS|US-MT|US-NC|US-ND|US-NE|US-NH|US-NJ|US-NM|US-NV|US-NY|US-OH|US-OK|US-OR|US-PA|US-PR|US-RI|US-SC|US-SD|US-TN|US-TX|US-UM|US-UT|US-VA|US-VI|US-VT|US-WA|US-WI|US-WV|US-WY"
      }
    ]
  }
  ,
};
