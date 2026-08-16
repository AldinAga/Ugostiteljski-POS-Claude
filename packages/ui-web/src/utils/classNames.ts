/**
 * Utility function to merge class names conditionally
 * Similar to clsx but simpler implementation
 */
type ClassValue = string | number | boolean | undefined | null | ClassValue[];

function classNames(...args: ClassValue[]): string {
  const classes: string[] = [];

  for (const arg of args) {
    if (!arg) continue;

    if (typeof arg === 'string' || typeof arg === 'number') {
      classes.push(String(arg));
    } else if (Array.isArray(arg)) {
      const inner = classNames(...arg);
      if (inner) classes.push(inner);
    } else if (typeof arg === 'object') {
      for (const [key, value] of Object.entries(arg as Record<string, boolean | undefined>)) {
        if (value) classes.push(key);
      }
    }
  }

  return classes.join(' ');
}

export { classNames };
