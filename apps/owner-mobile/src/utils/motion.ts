/** Modal transition for the OS "reduce motion" setting: a slide-in sheet becomes an instant swap. */
export function modalAnimation(reduceMotion: boolean): 'slide' | 'none' {
  return reduceMotion ? 'none' : 'slide';
}
