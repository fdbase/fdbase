/**
 * ProviderAdvancedFields — Collapsible provider request options
 * (`is_default`, `sort_order`, `extra_headers`, `extra_body`).
 */
import { type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { ToneInput, ToneSwitch } from "../../ui";

export interface ProviderAdvancedFieldsProps {
  isDefault: boolean;
  sortOrder: string;
  extraHeaders: string;
  extraBody: string;
  headersError: string | null;
  bodyError: string | null;
  readOnly?: boolean;
  onIsDefaultChange: (val: boolean) => void;
  onSortOrderChange: (val: string) => void;
  onExtraHeadersChange: (val: string) => void;
  onExtraBodyChange: (val: string) => void;
}

export function ProviderAdvancedFields(props: ProviderAdvancedFieldsProps): JSX.Element {
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2">
          <ToneSwitch
            size="sm"
            checked={props.isDefault}
            disabled={props.readOnly}
            accessibilityLabel={t("settings.providers.setDefault")}
            testID="provider-form-default-switch"
            onChange={props.onIsDefaultChange}
          />
          <Text class="text-base text-foreground">{t("settings.providers.setDefault")}</Text>
        </View>
        <ToneInput
          label={t("settings.providers.sortOrderLabel")}
          value={props.sortOrder}
          readonly={props.readOnly}
          class="w-[120px]"
          onChange={props.onSortOrderChange}
        />
      </View>
      <ToneInput
        label={t("settings.providers.extraHeaders")}
        value={props.extraHeaders}
        placeholder={t("settings.providers.extraHeadersPlaceholder")}
        multiline={true}
        readonly={props.readOnly}
        error={props.headersError}
        inputClass="min-h-[64px] font-mono text-sm"
        testID="provider-form-extra-headers"
        onChange={props.onExtraHeadersChange}
      />
      <ToneInput
        label={t("settings.providers.extraBody")}
        value={props.extraBody}
        placeholder={t("settings.providers.extraBodyPlaceholder")}
        multiline={true}
        readonly={props.readOnly}
        error={props.bodyError}
        inputClass="min-h-[64px] font-mono text-sm"
        testID="provider-form-extra-body"
        onChange={props.onExtraBodyChange}
      />
    </View>
  );
}
