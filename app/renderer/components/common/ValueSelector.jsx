import React from 'react';
import { observer } from 'mobx-react-lite';
import Select from 'react-select';
import { selectOptionColors } from '@styles';
import { t } from '../i18n';

const ValueSelector = ({ options, onChange, defaultValue = undefined, value = undefined, formatOptionLabel = undefined, translated = false }) =>
    <Select
        className="form-select"
        styles={selectOptionColors}
        options={options}
        value={value}
        defaultValue={defaultValue}
        getOptionValue={option => String(option.id === undefined ? option.value : option.id)}
        getOptionLabel={option => translated ? t(option.label) : option.label}
        formatOptionLabel={formatOptionLabel}
        onChange={value => onChange(value)}
        menuPortalTarget={document.body}
        menuPosition="absolute"
        menuPlacement="auto"
        maxMenuHeight={220} />;

export default observer(ValueSelector);
