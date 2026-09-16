/**
 * Validation utilities for forms
 */

export interface ValidationResult {
  isValid: boolean;
  error?: string;
}

export interface Validator<T = string> {
  (value: T): ValidationResult;
}

export interface FieldValidation {
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  custom?: Validator;
}

/**
 * Required field validator
 */
export const required =
  (message: string = 'This field is required'): Validator =>
  (value) => {
    const isEmpty = value === undefined || value === null || value === '';
    return {
      isValid: !isEmpty,
      error: isEmpty ? message : undefined,
    };
  };

/**
 * Email validator
 */
export const email =
  (message: string = 'Please enter a valid email address'): Validator =>
  (value) => {
    if (!value) return { isValid: true };
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return {
      isValid: emailRegex.test(value),
      error: emailRegex.test(value) ? undefined : message,
    };
  };

/**
 * Phone validator (Croatian format)
 */
export const phone =
  (message: string = 'Please enter a valid phone number'): Validator =>
  (value) => {
    if (!value) return { isValid: true };
    // Strip everything except digits and a leading '+' so the international
    // prefix survives cleaning (a bare \D strip would remove it too).
    const cleaned = value.replace(/[^\d+]/g, '');
    // Croatian mobile numbers: 09X XXXXXXX or +385 9X XXXXXXX
    const croatianRegex = /^(\+385|0)9[1-9]\d{7}$/;
    return {
      isValid: croatianRegex.test(cleaned),
      error: croatianRegex.test(cleaned) ? undefined : message,
    };
  };

/**
 * OIB validator (Croatian tax ID - 11 digits with checksum)
 */
export const oib =
  (message: string = 'Please enter a valid OIB'): Validator =>
  (value) => {
    if (!value) return { isValid: true };
    const cleaned = value.replace(/\D/g, '');

    if (cleaned.length !== 11) {
      return { isValid: false, error: message };
    }

    // Checksum validation for OIB
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      sum += parseInt(cleaned[i], 10);
      sum *= 10;
      sum %= 11;
      if (sum === 10) sum = 1;
    }
    sum *= 10;
    sum %= 11;
    const checkDigit = sum === 10 ? 0 : sum;

    return {
      isValid: checkDigit === parseInt(cleaned[10], 10),
      error: checkDigit === parseInt(cleaned[10], 10) ? undefined : message,
    };
  };

/**
 * Minimum length validator
 */
export const minLength =
  (min: number, message?: string): Validator =>
  (value) => {
    if (!value) return { isValid: true };
    const valid = value.length >= min;
    return {
      isValid: valid,
      error: valid ? undefined : message || `Minimum length is ${min} characters`,
    };
  };

/**
 * Maximum length validator
 */
export const maxLength =
  (max: number, message?: string): Validator =>
  (value) => {
    if (!value) return { isValid: true };
    const valid = value.length <= max;
    return {
      isValid: valid,
      error: valid ? undefined : message || `Maximum length is ${max} characters`,
    };
  };

/**
 * Pattern validator
 */
export const pattern =
  (regex: RegExp, message: string = 'Invalid format'): Validator =>
  (value) => {
    if (!value) return { isValid: true };
    return {
      isValid: regex.test(value),
      error: regex.test(value) ? undefined : message,
    };
  };

/**
 * Numeric validator
 */
export const numeric =
  (message: string = 'Please enter a valid number'): Validator<string | number> =>
  (value) => {
    if (!value && value !== 0) return { isValid: true };
    const valid = !isNaN(Number(value));
    return {
      isValid: valid,
      error: valid ? undefined : message,
    };
  };

/**
 * Positive number validator
 */
export const positive =
  (message: string = 'Please enter a positive number'): Validator<string | number> =>
  (value) => {
    if (!value && value !== 0) return { isValid: true };
    const num = Number(value);
    const valid = !isNaN(num) && num > 0;
    return {
      isValid: valid,
      error: valid ? undefined : message,
    };
  };

/**
 * Min value validator
 */
export const min =
  (minVal: number, message?: string): Validator<string | number> =>
  (value) => {
    if (!value && value !== 0) return { isValid: true };
    const num = Number(value);
    const valid = !isNaN(num) && num >= minVal;
    return {
      isValid: valid,
      error: valid ? undefined : message || `Value must be at least ${minVal}`,
    };
  };

/**
 * Max value validator
 */
export const max =
  (maxVal: number, message?: string): Validator<string | number> =>
  (value) => {
    if (!value && value !== 0) return { isValid: true };
    const num = Number(value);
    const valid = !isNaN(num) && num <= maxVal;
    return {
      isValid: valid,
      error: valid ? undefined : message || `Value must be at most ${maxVal}`,
    };
  };

/**
 * URL validator
 */
export const url =
  (message: string = 'Please enter a valid URL'): Validator =>
  (value) => {
    if (!value) return { isValid: true };
    try {
      new URL(value);
      return { isValid: true };
    } catch {
      return { isValid: false, error: message };
    }
  };

/**
 * Password strength validator
 */
export const strongPassword =
  (message?: string): Validator =>
  (value) => {
    if (!value) return { isValid: true };

    const hasMinLength = value.length >= 8;
    const hasUpper = /[A-Z]/.test(value);
    const hasLower = /[a-z]/.test(value);
    const hasNumber = /\d/.test(value);
    const hasSpecial = /[!@#$%^&*(),.?":{}|<>]/.test(value);

    const valid = hasMinLength && hasUpper && hasLower && hasNumber && hasSpecial;

    return {
      isValid: valid,
      error: valid
        ? undefined
        : message ||
          'Password must be at least 8 characters with uppercase, lowercase, number, and special character',
    };
  };

/**
 * Compose multiple validators
 */
export const compose =
  (...validators: Validator[]): Validator =>
  (value) => {
    for (const validator of validators) {
      const result = validator(value);
      if (!result.isValid) {
        return result;
      }
    }
    return { isValid: true };
  };

/**
 * Validate an entire form object
 */
export const validateForm = <T extends Record<string, unknown>>(
  values: T,
  validators: Partial<Record<keyof T, Validator | Validator[]>>
): Partial<Record<keyof T, string>> => {
  const errors: Partial<Record<keyof T, string>> = {};

  for (const [key, validator] of Object.entries(validators)) {
    if (!validator) continue;
    const validatorsArray = Array.isArray(validator) ? validator : [validator];
    for (const v of validatorsArray) {
      const result = v(values[key]);
      if (!result.isValid) {
        errors[key as keyof T] = result.error || 'Invalid value';
        break;
      }
    }
  }

  return errors;
};

/**
 * Check if form has errors
 */
export const hasErrors = (errors: Record<string, string | undefined>): boolean => {
  return Object.values(errors).some((error) => error !== undefined && error !== '');
};

/**
 * Get first error from form errors
 */
export const getFirstError = (errors: Record<string, string | undefined>): string | undefined => {
  for (const error of Object.values(errors)) {
    if (error) return error;
  }
  return undefined;
};
