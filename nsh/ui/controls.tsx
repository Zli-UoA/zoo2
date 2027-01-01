import {
  Text,
  token,
  View,
  windowSize,
  type JSX,
  type AutoCapitalize,
  type InputRef,
  type InputStyle,
  type KeyboardType,
  type ReturnKeyType,
  type StyleProp,
  type ViewStyle,
} from "nsh";
import {
  Button,
  Checkbox,
  Input,
  Switch,
  Tab,
  Tabs,
  type AccessibilityRole,
  type AccessibilityState,
} from "nsh/base";
import { t } from "nsh/i18n";

export type UiButtonVariant =
  | "primary"
  | "secondary"
  | "outline"
  | "ghost"
  | "danger";

export type UiButtonSize = "sm" | "md" | "lg" | "iconSm" | "icon" | "iconLg";

const BUTTON_BASE =
  "flex-row items-center justify-center gap-1.5 rounded-lg font-medium transition-colors active:opacity-80 disabled:opacity-50";

const BUTTON_VARIANTS: Record<UiButtonVariant, string> = {
  primary: "bg-primary text-primary-foreground",
  secondary: "bg-secondary text-secondary-foreground",
  outline: "border border-border bg-card text-foreground hover:bg-accent",
  ghost: "text-muted-foreground hover:bg-accent active:bg-accent",
  danger: "bg-destructive/10 text-destructive hover:bg-destructive/15",
};

const BUTTON_SIZES: Record<UiButtonSize, string> = {
  sm: "h-8 px-2.5 text-xs",
  md: "h-10 px-3.5 text-sm",
  lg: "h-11 px-4 text-sm font-semibold",
  iconSm: "size-8 shrink-0",
  icon: "size-10 shrink-0",
  iconLg: "size-11 shrink-0",
};

export function uiButtonClass(
  variant: UiButtonVariant = "secondary",
  size: UiButtonSize = "md",
  extra = "",
): string {
  return `${BUTTON_BASE} ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]} ${extra}`.trim();
}

export function UiButton(props: {
  variant?: UiButtonVariant;
  size?: UiButtonSize;
  class?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  accessibilityLabel?: string;
  accessibilityState?: AccessibilityState;
  role?: AccessibilityRole;
  disabled?: boolean;
  selected?: boolean;
  busy?: boolean;
  expanded?: boolean | null;
  onPress?: () => void;
  children?: JSX.Element;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={props.accessibilityState}
      role={props.role}
      disabled={props.disabled}
      selected={props.selected}
      busy={props.busy}
      expanded={props.expanded}
      onPress={props.onPress}
      class={uiButtonClass(props.variant, props.size, props.class)}
      style={props.style}
    >
      {props.children}
    </Button>
  );
}

export function TextField(props: {
  testID?: string;
  accessibilityLabel?: string;
  value?: string;
  placeholder?: string;
  autoCapitalize?: AutoCapitalize;
  autoCorrect?: boolean;
  maxLength?: number;
  keyboardType?: KeyboardType;
  returnKeyType?: ReturnKeyType;
  disabled?: boolean;
  multiline?: boolean;
  autoFocus?: boolean;
  readonly?: boolean;
  masked?: boolean;
  onChange?: (event: { value: string }) => void;
  onSubmit?: (event: { text: string }) => void;
  ref?: InputRef | ((node: InputRef) => void);
  class?: string;
  style?: InputStyle;
}) {
  const multiline = props.multiline === true;
  const layout = props.class ?? "";
  return (
    <Input
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      ref={props.ref}
      value={props.value}
      placeholder={props.placeholder}
      autoCapitalize={props.autoCapitalize}
      autoCorrect={props.autoCorrect}
      maxLength={props.maxLength}
      keyboardType={props.keyboardType}
      returnKeyType={props.returnKeyType}
      disabled={props.disabled}
      multiline={multiline}
      autoFocus={props.autoFocus}
      readonly={props.readonly}
      masked={props.masked}
      onChange={props.onChange}
      onSubmit={props.onSubmit}
      class={`w-full rounded-xl border border-border bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary ${layout}`}
      style={
        multiline
          ? {
              textAlignVertical: "top",
              paddingTop: 10,
              paddingBottom: 10,
              minHeight: 72,
              maxHeight: 180,
              placeholderColor: token("muted-foreground"),
              caretColor: token("foreground"),
              ...(props.style ?? {}),
            }
          : {
              height: 44,
              minHeight: 44,
              paddingTop: 0,
              paddingBottom: 0,
              textAlignVertical: "center",
              placeholderColor: token("muted-foreground"),
              caretColor: token("foreground"),
            }
      }
    />
  );
}

export function CheckboxField(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  testID?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  inline?: boolean;
  class?: string;
}) {
  return (
    <Checkbox
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.checked)}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      class={
        props.inline
          ? `flex-row items-center gap-2 ${props.class ?? ""}`
          : `flex-row items-start gap-2.5 ${props.class ?? ""}`
      }
      indicatorClass={`group ${props.inline ? "" : "mt-0.5"} size-5 shrink-0 items-center justify-center rounded border border-border bg-card checked:border-primary checked:bg-primary`}
      indicator={
        <Text class="text-xs font-semibold text-primary-foreground opacity-0 group-checked:opacity-100">
          ✓
        </Text>
      }
    >
      <If when={props.inline}>
        <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      </If>
      <If when={!props.inline}>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-sm font-medium text-foreground">{props.label}</Text>
          {props.description ? (
            <Text class="text-xs text-muted-foreground">{props.description}</Text>
          ) : null}
        </View>
      </If>
    </Checkbox>
  );
}

export const switchTrackClass =
  "h-6 w-11 rounded-full bg-muted p-0.5 checked:bg-primary transition-colors disabled:opacity-50";
export const switchThumbClass =
  "size-5 rounded-full bg-background shadow transition-transform checked:translate-x-5";

export function UiSwitch(props: {
  checked: boolean;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  onChange: (checked: boolean) => void;
  children?: JSX.Element;
}) {
  return (
    <Switch
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.checked)}
      accessibilityLabel={props.accessibilityLabel}
      class={props.class ?? "flex-row items-center"}
      trackClass={switchTrackClass}
      thumbClass={switchThumbClass}
    >
      {props.children}
    </Switch>
  );
}

export function SwitchRow(props: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <View class="flex-row items-center justify-between gap-4">
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-foreground">{props.label}</Text>
        {props.description ? (
          <Text class="text-xs text-muted-foreground">{props.description}</Text>
        ) : null}
      </View>
      <UiSwitch
        testID={props.testID}
        checked={props.checked}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        onChange={props.onChange}
        class="shrink-0"
      />
    </View>
  );
}

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  testID?: string;
  disabled?: boolean;
}

export function SegmentedTabs<T extends string>(props: {
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  accessibilityLabel?: string;
  disabled?: boolean;
  stretch?: boolean;
}) {
  return (
    <Tabs
      orientation="horizontal"
      accessibilityLabel={props.accessibilityLabel}
      class="flex-row gap-1 rounded-lg bg-secondary p-1"
    >
      <Each of={[...props.options]} key={(option) => option.value}>
        {(option) => (
          <Tab
            testID={option().testID}
            selected={props.value === option().value}
            disabled={props.disabled === true || option().disabled === true}
            onPress={() => props.onChange(option().value)}
            accessibilityLabel={option().label}
            class={
              props.stretch === false
                ? "group h-8 flex-row items-center justify-center rounded-md px-3 selected:bg-card active:opacity-80"
                : "group h-8 flex-1 flex-row items-center justify-center rounded-md selected:bg-card active:opacity-80"
            }
          >
            <Text class="text-xs font-medium text-muted-foreground group-selected:font-semibold group-selected:text-foreground">
              {option().label}
            </Text>
          </Tab>
        )}
      </Each>
    </Tabs>
  );
}

export function SheetHeader(props: {
  title: string;
  onClose: () => void;
  closeLabel?: string;
  testID?: string;
  closeTestID?: string;
}) {
  return (
    <View class="flex-row items-center justify-between gap-3">
      <Text
        testID={props.testID}
        class="min-w-0 flex-1 text-lg font-semibold text-card-foreground"
      >
        {props.title}
      </Text>
      <UiButton
        variant="ghost"
        size="sm"
        testID={props.closeTestID}
        accessibilityLabel={props.closeLabel ?? t("common.close")}
        onPress={props.onClose}
      >
        <Text class="text-xs font-medium text-muted-foreground">
          {props.closeLabel ?? t("common.close")}
        </Text>
      </UiButton>
    </View>
  );
}

export const sheetPopupClass =
  "gap-4 bg-card px-5 pb-[calc(env(safe-area-inset-bottom)+20px)] pt-5";

/** Bounds a sheet's scroll area to the room left in the window (in terminal rows too). */
export function sheetScrollMaxHeight(maxHeight = 470): number {
  return Math.max(96, Math.min(maxHeight, Math.round(windowSize().height - 260)));
}

export const paneHeaderClass =
  "flex-row items-center gap-3 h-14 border-b border-border bg-background px-4";
