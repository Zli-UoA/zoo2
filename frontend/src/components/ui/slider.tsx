import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import type { ComponentProps } from "react";

import { cn } from "cn";

export interface SliderProps extends ComponentProps<typeof SliderPrimitive.Root<number>> {
  /** つまみ（中の input）の名前。スクリーンリーダーが読み上げる。 */
  thumbLabel: string;
  /** 値の読み上げ（例: 倍率を「150%」と読ませる）。 */
  getAriaValueText?: (value: number) => string;
}

/** 1 つの値を選ぶスライダー。つまみは 1 つだけ。 */
export function Slider({ className, thumbLabel, getAriaValueText, ...props }: SliderProps) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      className={cn("relative flex touch-none items-center select-none", className)}
      {...props}
    >
      <SliderPrimitive.Control className="flex h-5 w-full cursor-pointer items-center data-disabled:cursor-not-allowed data-disabled:opacity-50">
        <SliderPrimitive.Track className="relative h-1 w-full rounded-full bg-input">
          <SliderPrimitive.Indicator className="rounded-full bg-primary" />
          <SliderPrimitive.Thumb
            getAriaLabel={() => thumbLabel}
            getAriaValueText={getAriaValueText ? (_, value) => getAriaValueText(value) : undefined}
            className="block size-4 rounded-full border border-primary bg-background shadow outline-none has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50"
          />
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}
