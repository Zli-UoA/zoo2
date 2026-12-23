pub(crate) use crate::MAX_MESSAGE_CONTENT_LENGTH;
pub(crate) const MAX_CHANNEL_NAME_LENGTH: usize = 80;
pub(crate) const MAX_CHANNEL_DESCRIPTION_LENGTH: usize = 250;

pub(crate) fn validate_channel_name(value: &str) -> Result<(), crate::Error> {
    crate::ports::host()?.validate_channel_name(value)
}
pub(crate) fn validate_upload_mime(value: &str) -> Result<(), crate::Error> {
    crate::ports::host()?.validate_upload_mime(value)
}
