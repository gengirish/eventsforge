import type { FieldSemantic, FieldType } from "@prisma/client";

/**
 * How a registration field type and semantic are named to a human. One definition, shared by
 * the form builder (`field-editor.tsx`) and the homepage's event-type cards — so the homepage
 * can only ever show a field the builder actually offers, under the name the builder uses.
 * Keyed by the Prisma enums: removing a type is a compile error here, not a stale card.
 */
export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  TEXT: "Short text",
  TEXTAREA: "Long text",
  EMAIL: "Email address",
  PHONE: "Phone number",
  NUMBER: "Number",
  SELECT: "Choose one",
  MULTISELECT: "Choose several",
  CHECKBOX: "Tick box",
  DATE: "Date",
  FILE: "File upload",
};

export const FIELD_SEMANTIC_LABELS: Record<FieldSemantic, string> = {
  DATE_OF_BIRTH: "Date of birth",
  TSHIRT_SIZE: "T-shirt size",
  GENDER: "Gender",
  BLOOD_GROUP: "Blood group",
  EMERGENCY_CONTACT_NAME: "Emergency contact name",
  EMERGENCY_CONTACT_PHONE: "Emergency contact phone",
};
